import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  createUserWithEmailAndPassword,
  deleteUser,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
} from "firebase/auth";
import type { User } from "firebase/auth";
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import type { Unsubscribe } from "firebase/firestore";
import { Capacitor } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";
import {
  deleteToken,
  getMessaging,
  getToken,
  isSupported as isMessagingSupported,
  onMessage,
} from "firebase/messaging";
import {
  onDisconnect,
  ref,
  serverTimestamp as realtimeServerTimestamp,
  set,
} from "firebase/database";
import { CallEndReason, CallKit } from "ionic-callkit";
import {
  ArrowDownLeft, ArrowLeft, ArrowUpLeft, Bell, Check, CircleHelp, Clock3,
  Headphones, Heart, LogOut, Mic, MicOff, MoreHorizontal, Phone, PhoneCall,
  PhoneOff, Plus, Search, Settings2, ShieldCheck, Sparkles, UserRound, Users, Video,
  VideoOff, Volume2, VolumeX, X,
} from "lucide-react";
import { auth, db, firebaseApp, firebaseVapidKey, getRtcConfiguration, rtdb } from "./lib/firebase.ts";
import type { AllowedEmail, CallLog, Member } from "./lib/firebase.ts";

type CallMode = "voice" | "video";
type RingtoneStyle = "wasl" | "classic" | "soft";
type NativeCallAction = { callId: string; action: "answer" | "reject" | "end" };
type ActiveCall = {
  id: string;
  peer: Member;
  mode: CallMode;
  direction: "outgoing" | "incoming";
  status: "ringing" | "connecting" | "active";
  createdAt: string;
  localStream?: MediaStream;
  remoteStream?: MediaStream;
  muted: boolean;
  cameraEnabled: boolean;
  startedAt?: number;
};
type SinkSelectableMedia = HTMLMediaElement & { setSinkId: (sinkId: string) => Promise<void> };

const ringtonePatterns: Record<RingtoneStyle, {
  label: string;
  volume: number;
  notes: Array<{ frequency: number; duration: number; gap: number }>;
  repeatMs: number;
}> = {
  wasl: {
    label: "وصل",
    volume: 0.045,
    notes: [
      { frequency: 660, duration: 0.16, gap: 0.08 },
      { frequency: 784, duration: 0.16, gap: 0.08 },
      { frequency: 988, duration: 0.22, gap: 0.65 },
    ],
    repeatMs: 1550,
  },
  classic: {
    label: "كلاسيكية",
    volume: 0.045,
    notes: [
      { frequency: 880, duration: 0.18, gap: 0.12 },
      { frequency: 880, duration: 0.18, gap: 0.12 },
      { frequency: 659, duration: 0.24, gap: 0.7 },
    ],
    repeatMs: 1750,
  },
  soft: {
    label: "هادئة",
    volume: 0.03,
    notes: [
      { frequency: 523, duration: 0.28, gap: 0.16 },
      { frequency: 659, duration: 0.28, gap: 0.78 },
    ],
    repeatMs: 1700,
  },
};

function scheduleRingtone(
  context: AudioContext,
  oscillator: OscillatorNode,
  gain: GainNode,
  style: RingtoneStyle,
) {
  const pattern = ringtonePatterns[style];
  const start = context.currentTime;
  let offset = 0;
  gain.gain.cancelScheduledValues(start);
  for (const note of pattern.notes) {
    const noteStart = start + offset;
    oscillator.frequency.setValueAtTime(note.frequency, noteStart);
    gain.gain.setValueAtTime(0.0001, noteStart);
    gain.gain.linearRampToValueAtTime(pattern.volume, noteStart + 0.015);
    gain.gain.setTargetAtTime(0.0001, noteStart + note.duration, 0.025);
    offset += note.duration + note.gap;
  }
}

const initials = (name: string) =>
  name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? "").join("");

function friendlyError(error: unknown) {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "";
  const message = error instanceof Error ? error.message : "حدث خطأ غير متوقع.";
  if (/not authorized|not allowlisted|email.*allowlist|غير مصرح/i.test(message)) {
    return "هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة لإضافته.";
  }
  if (code.includes("permission-denied")) return "ليست لديك صلاحية لتنفيذ هذا الإجراء.";
  if (code === "auth/invalid-credential" || code === "auth/user-not-found" || code === "auth/wrong-password") {
    return "تعذر تسجيل الدخول. قد يكون البريد غير مصرح له بعد أو أن بيانات الدخول غير صحيحة؛ تواصل مع مسؤول المجموعة إذا لم تصلك دعوة.";
  }
  if (code === "auth/email-already-in-use") return "هذا البريد مسجل بالفعل. سجّل الدخول بدلاً من إنشاء حساب جديد.";
  if (code === "auth/weak-password") return "كلمة المرور ضعيفة. استخدم ٦ أحرف على الأقل.";
  if (code === "auth/too-many-requests") return "محاولات كثيرة. انتظر قليلاً ثم حاول مرة أخرى.";
  if (/NotAllowedError|Permission denied|Permission dismissed/i.test(message)) {
    return "لم نتمكن من استخدام الميكروفون أو الكاميرا. اسمح بالوصول من إعدادات المتصفح ثم حاول مجدداً.";
  }
  if (/NotFoundError|DevicesNotFoundError/i.test(message)) {
    return "لم يتم العثور على ميكروفون أو كاميرا متاحة على هذا الجهاز.";
  }
  if (/NotReadableError|TrackStartError/i.test(message)) {
    return "الميكروفون أو الكاميرا قيد الاستخدام من تطبيق آخر.";
  }
  if (/SecurityError|secure context/i.test(message)) {
    return "المكالمات تحتاج إلى اتصال آمن HTTPS وإذن الوصول للميكروفون والكاميرا.";
  }
  return message;
}

function timestampToIso(value: unknown) {
  if (value instanceof Timestamp) return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return new Date().toISOString();
}

function mapCallLog(id: string, value: Record<string, unknown>): CallLog {
  return {
    id,
    owner_id: String(value.owner_id ?? ""),
    caller_id: String(value.caller_id ?? ""),
    callee_id: String(value.callee_id ?? ""),
    call_type: value.call_type === "video" ? "video" : "voice",
    status: value.status === "missed" || value.status === "declined" ? value.status : "completed",
    started_at: timestampToIso(value.started_at),
    duration_seconds: Number(value.duration_seconds ?? 0),
  };
}

function App() {
  const [authReady, setAuthReady] = useState(false);
  const [isRegister, setIsRegister] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authMessage, setAuthMessage] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [user, setUser] = useState<User | null>(null);
  const [myName, setMyName] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [registeredEmails, setRegisteredEmails] = useState<Set<string>>(new Set());
  const [nicknameById, setNicknameById] = useState<Map<string, string>>(new Map());
  const [allowlist, setAllowlist] = useState<AllowedEmail[]>([]);
  const [logs, setLogs] = useState<CallLog[]>([]);
  const [onlineIds, setOnlineIds] = useState<Set<string>>(new Set());
  const [page, setPage] = useState<"home" | "recents" | "admin">("home");
  const [search, setSearch] = useState("");
  const [nicknameMember, setNicknameMember] = useState<Member | null>(null);
  const [nicknameDraft, setNicknameDraft] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState<"admin" | "member">("member");
  const [adminError, setAdminError] = useState("");
  const [call, setCall] = useState<ActiveCall | null>(null);
  const [incoming, setIncoming] = useState<{ callId: string; from: string; mode: CallMode; createdAt: string } | null>(null);
  const [ringtoneMuted, setRingtoneMuted] = useState(false);
  const [ringtoneStyle, setRingtoneStyle] = useState<RingtoneStyle>(() => {
    const saved = localStorage.getItem("wasl-ringtone");
    return saved === "classic" || saved === "soft" ? saved : "wasl";
  });
  const [showRingtoneSettings, setShowRingtoneSettings] = useState(false);
  const [callSeconds, setCallSeconds] = useState(0);
  const [callError, setCallError] = useState("");
  const [speakerOn, setSpeakerOn] = useState(true);
  const [speakerSupported, setSpeakerSupported] = useState(false);
  const [pushSetupBusy, setPushSetupBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState("");
  const [pushMessageError, setPushMessageError] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushTokenId, setPushTokenId] = useState("");
  const [nativeIncomingCallId, setNativeIncomingCallId] = useState<string | null>(null);
  const [nativeCallAction, setNativeCallAction] = useState<NativeCallAction | null>(null);
  const incomingCallsUnsubscribe = useRef<Unsubscribe | null>(null);
  const callUnsubscribes = useRef<Unsubscribe[]>([]);
  const pushWorkerRegistration = useRef<ServiceWorkerRegistration | null>(null);
  const peerConnection = useRef<RTCPeerConnection | null>(null);
  const pendingCandidates = useRef<RTCIceCandidateInit[]>([]);
  const presenceSession = useRef(crypto.randomUUID());
  const callRef = useRef<ActiveCall | null>(null);
  const incomingRef = useRef(incoming);
  const membersRef = useRef(members);
  const nicknameRef = useRef(nicknameById);
  const authFlowInProgress = useRef(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const nativeCallSetup = useRef<Promise<void> | null>(null);
  const userRef = useRef(user);

  function configureNativeCalls() {
    if (!Capacitor.isNativePlatform()) return Promise.resolve();
    if (!nativeCallSetup.current) {
      nativeCallSetup.current = CallKit.setup({
        appName: "وصل",
        supportsVideo: true,
        android: {
          selfManaged: true,
          incomingCallScreen: "native",
          incomingCallChannelName: "مكالمات وصل",
          foregroundService: {
            channelId: "wasl-active-call",
            channelName: "مكالمات وصل",
            notificationTitle: "مكالمة نشطة عبر وصل",
            notificationIcon: "ic_launcher",
          },
          answerReachabilityTimeout: 25000,
          canMakeMultipleCalls: false,
        },
        ios: { includesCallsInRecents: true },
      }).catch((error: unknown) => {
        nativeCallSetup.current = null;
        throw error;
      });
    }
    return nativeCallSetup.current;
  }

  async function saveNativeCallToken(ownerId: string, token: string) {
    if (!db) throw new Error("تعذر حفظ رمز المكالمة قبل إعداد Firebase.");
    const platform = Capacitor.getPlatform();
    if (platform !== "ios" && platform !== "android") return;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const deviceId = `${platform}-${hash}`;
    await setDoc(doc(db, "push_tokens", ownerId, "devices", deviceId), {
      owner_id: ownerId,
      token,
      platform,
      updated_at: serverTimestamp(),
      user_agent: `${platform} native app`,
    }, { merge: true });
    localStorage.setItem(`wasl_native_push_token_${ownerId}`, deviceId);
    setPushTokenId(deviceId);
    setPushEnabled(true);
  }

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    if (!nativeCallAction) return;
    if (nativeCallAction.action === "answer") {
      if (incoming?.callId !== nativeCallAction.callId) return;
      if (!members.some((member) => member.id === incoming.from)) return;
      setNativeCallAction(null);
      void acceptCall(true);
      return;
    }
    if (nativeCallAction.action === "reject") {
      if (incoming?.callId !== nativeCallAction.callId) return;
      setNativeCallAction(null);
      void declineCall(true);
      return;
    }
    setNativeCallAction(null);
    setNativeIncomingCallId(null);
    if (callRef.current?.id === nativeCallAction.callId) {
      void finishCall(false, "completed", true);
    } else if (incomingRef.current?.callId === nativeCallAction.callId) {
      incomingRef.current = null;
      setIncoming(null);
    }
  }, [nativeCallAction, incoming, members]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    void configureNativeCalls()
      .then(async () => {
        await CallKit.setAvailable({ available: Boolean(user) });
        const storageKey = user ? `wasl_native_push_token_${user.uid}` : "";
        if (user && localStorage.getItem(storageKey)) {
          const { token } = await CallKit.registerVoipToken();
          await saveNativeCallToken(user.uid, token);
        }
      })
      .catch((error: unknown) => setCallError(`تعذر ضبط استقبال المكالمات: ${friendlyError(error)}`));
  }, [user]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let disposed = false;
    const listeners: PluginListenerHandle[] = [];
    const addNativeAction = (action: NativeCallAction["action"], callId: string) => {
      setNativeIncomingCallId(callId);
      setNativeCallAction({ callId, action });
    };
    void (async () => {
      await configureNativeCalls();
      listeners.push(await CallKit.addListener("voipToken", ({ token }) => {
        const ownerId = userRef.current?.uid;
        if (ownerId) {
          void saveNativeCallToken(ownerId, token)
            .catch((error: unknown) => setCallError(`تعذر تحديث تسجيل المكالمات: ${friendlyError(error)}`));
        }
      }));
      listeners.push(await CallKit.addListener("incomingCall", ({ callId }) => setNativeIncomingCallId(callId)));
      listeners.push(await CallKit.addListener("callAnswered", ({ callId }) => addNativeAction("answer", callId)));
      listeners.push(await CallKit.addListener("callRejected", ({ callId }) => addNativeAction("reject", callId)));
      listeners.push(await CallKit.addListener("callEnded", ({ callId }) => addNativeAction("end", callId)));
      listeners.push(await CallKit.addListener("muted", ({ callId, muted }) => {
        const active = callRef.current;
        if (!active || active.id !== callId) return;
        active.localStream?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
        const updated = { ...active, muted };
        callRef.current = updated;
        setCall(updated);
      }));
      listeners.push(await CallKit.addListener("speakerChanged", ({ callId, on }) => {
        if (callId && callRef.current?.id !== callId) return;
        setSpeakerOn(on);
      }));
      if (disposed) {
        listeners.forEach((listener) => void listener.remove());
        return;
      }
      if (Capacitor.getPlatform() === "android") await CallKit.setReachable();
      const { events } = await CallKit.getInitialEvents();
      for (const event of events) {
        const callId = event.data.callId;
        if (typeof callId !== "string") continue;
        if (event.name === "incomingCall") setNativeIncomingCallId(callId);
        else if (event.name === "callAnswered") addNativeAction("answer", callId);
        else if (event.name === "callRejected") addNativeAction("reject", callId);
        else if (event.name === "callEnded") addNativeAction("end", callId);
      }
      await CallKit.clearInitialEvents();
    })().catch((error: unknown) => {
      if (!disposed) setCallError(`تعذر تهيئة واجهة المكالمات الأصلية: ${friendlyError(error)}`);
    });
    return () => {
      disposed = true;
      listeners.forEach((listener) => void listener.remove());
    };
  }, []);

  useEffect(() => {
    if (!auth) {
      setAuthReady(true);
      return;
    }
    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      if (authFlowInProgress.current) return;
      setUser(nextUser);
      setAuthReady(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => { callRef.current = call; }, [call]);
  useEffect(() => { incomingRef.current = incoming; }, [incoming]);
  useEffect(() => { membersRef.current = members; }, [members]);
  useEffect(() => { nicknameRef.current = nicknameById; }, [nicknameById]);

  const displayName = useCallback((member: Member | undefined) => {
    if (!member) return "عضو وصل";
    const current = members.find((item) => item.id === member.id) ?? member;
    return nicknameById.get(member.id)?.trim()
      || current.nickname?.trim()
      || current.display_name
      || current.email.split("@")[0];
  }, [members, nicknameById]);
  const displayNameForId = useCallback((memberId: string) => {
    const member = members.find((item) => item.id === memberId);
    return member ? displayName(member) : nicknameById.get(memberId) ?? "عضو وصل";
  }, [displayName, members, nicknameById]);

  const loadWorkspace = useCallback(async (authUser: User) => {
    const firestore = db;
    if (!firestore || !authUser.email) return;
    const emailAddress = authUser.email.trim().toLowerCase();
    try {
      const invitationRef = doc(firestore, "allowed_emails", emailAddress);
      const invitationSnapshot = await getDoc(invitationRef);
      const invitation = invitationSnapshot.data() as Omit<AllowedEmail, "id"> | undefined;
      if (!invitationSnapshot.exists() || !invitation?.is_active) {
        setAuthMessage("هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة.");
        await firebaseSignOut(auth!);
        return;
      }

      const profileRef = doc(firestore, "profiles", authUser.uid);
      const profileData = {
        email: emailAddress,
        display_name: invitation.default_display_name,
        role: invitation.role,
        is_active: invitation.is_active,
      };
      const profileSnapshot = await getDoc(profileRef);
      if (profileSnapshot.exists()) {
        await setDoc(profileRef, profileData, { merge: true });
      } else {
        await setDoc(profileRef, {
          ...profileData,
          is_online: false,
          last_seen: serverTimestamp(),
        });
      }

      const syncedProfileSnapshot = await getDoc(profileRef);
      const profile = syncedProfileSnapshot.data() as Omit<Member, "id"> | undefined;
      if (!profile?.is_active) {
        setAuthMessage("هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة.");
        await firebaseSignOut(auth!);
        return;
      }
      const admin = profile.role === "admin";
      const [memberSnapshot, nicknameSnapshot, logSnapshot, missedCallsSnapshot] = await Promise.all([
        getDocs(admin
          ? query(collection(firestore, "profiles"), orderBy("display_name"))
          : query(collection(firestore, "profiles"), where("is_active", "==", true), orderBy("display_name"))),
        getDocs(query(collection(firestore, "custom_nicknames"), where("owner_id", "==", authUser.uid))),
        getDocs(query(
          collection(firestore, "call_logs"),
          where("owner_id", "==", authUser.uid),
          orderBy("started_at", "desc"),
          limit(30),
        )),
        getDocs(query(
          collection(firestore, "calls"),
          where("callee_id", "==", authUser.uid),
          where("status", "==", "missed"),
          limit(30),
        )),
      ]);
      const allProfiles = memberSnapshot.docs.map((entry) => ({
        ...(entry.data() as Omit<Member, "id">),
        id: entry.id,
      }));
      const activeProfiles = allProfiles.filter((item) => item.is_active);
      const names = new Map(nicknameSnapshot.docs.map((entry) => [
        entry.data().target_user_id as string,
        entry.data().nickname as string,
      ]));
      setNicknameById(names);
      setMyName(profile.display_name || emailAddress.split("@")[0] || "عضو وصل");
      setIsAdmin(admin);
      setRegisteredEmails(new Set(allProfiles.map((item) => item.email.toLowerCase())));
      setMembers(activeProfiles.filter((item) => item.id !== authUser.uid).map((item) => ({
        ...item,
        nickname: names.get(item.id),
      })));
      const callLogs = logSnapshot.docs.map((entry) => mapCallLog(entry.id, entry.data()));
      setLogs(callLogs);
      const existingLogIds = new Set(logSnapshot.docs.map((entry) => entry.id));
      await Promise.all(missedCallsSnapshot.docs
        .filter((entry) => !existingLogIds.has(`${entry.id}_${authUser.uid}`))
        .map((entry) => {
          const callData = entry.data();
          const log: CallLog = {
            id: `${entry.id}_${authUser.uid}`,
            owner_id: authUser.uid,
            caller_id: String(callData.caller_id),
            callee_id: authUser.uid,
            call_type: callData.call_type === "video" ? "video" : "voice",
            status: "missed",
            started_at: timestampToIso(callData.created_at),
            duration_seconds: 0,
          };
          return setDoc(doc(firestore, "call_logs", log.id), {
            ...log,
            started_at: callData.created_at ?? serverTimestamp(),
            created_at: serverTimestamp(),
          });
        }));
      setOnlineIds(new Set(activeProfiles.filter((item) => item.is_online).map((item) => item.id)));
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      setAuthMessage(code.includes("permission-denied")
        ? "هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة."
        : `تعذر تحميل بيانات المجموعة: ${friendlyError(error)}`);
    }
  }, []);

  const loadAllowlist = useCallback(async () => {
    if (!db) return;
    try {
      const snapshot = await getDocs(query(collection(db, "allowed_emails"), orderBy("email")));
      setAllowlist(snapshot.docs.map((entry) => ({
        ...(entry.data() as Omit<AllowedEmail, "id">),
        id: entry.id,
      })));
    } catch (error) {
      setAdminError(`تعذر تحميل قائمة الدعوات: ${friendlyError(error)}`);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) void loadAllowlist();
    else if (page === "admin") setPage("home");
  }, [isAdmin, loadAllowlist, page]);

  useEffect(() => {
    if (user) {
      setAuthMessage("");
      void loadWorkspace(user);
    } else {
      setMyName("");
      setIsAdmin(false);
      setMembers([]);
      setNicknameById(new Map());
      setLogs([]);
    }
  }, [user, loadWorkspace]);

  useEffect(() => {
    if (!user) {
      setPushEnabled(false);
      setPushTokenId("");
      return;
    }
    const storageKey = Capacitor.isNativePlatform()
      ? `wasl_native_push_token_${user.uid}`
      : `wasl_push_token_${user.uid}`;
    const savedTokenId = localStorage.getItem(storageKey);
    setPushTokenId(savedTokenId ?? "");
    setPushEnabled(Boolean(savedTokenId));
  }, [user]);

  useEffect(() => {
    if (!user || !firebaseApp) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    void (async () => {
      if (!(await isMessagingSupported())) return;
      const messaging = getMessaging(firebaseApp);
      if (cancelled) return;
      unsubscribe = onMessage(messaging, (payload) => {
        const data = payload.data;
        if (data?.event !== "call_ended" || !data.callId) return;
        void (async () => {
          const registration = pushWorkerRegistration.current
            ?? await navigator.serviceWorker.getRegistration("/");
          const notifications = await registration?.getNotifications({ tag: `wasl-call-${data.callId}` });
          notifications?.forEach((notification) => notification.close());
        })().catch((error: unknown) => setCallError(`تعذر إغلاق تنبيه المكالمة: ${friendlyError(error)}`));
      });
      if ("serviceWorker" in navigator && Notification.permission === "granted") {
        pushWorkerRegistration.current = await navigator.serviceWorker.getRegistration("/") ?? null;
      }
    })().catch((error: unknown) => setCallError(`تعذر تهيئة تنبيهات المكالمات: ${friendlyError(error)}`));
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [user]);

  useEffect(() => {
    if (!db || !user) return;
    return onSnapshot(doc(db, "profiles", user.uid), (snapshot) => {
      if (!snapshot.exists()) return;
      const profile = snapshot.data() as Omit<Member, "id">;
      if (!profile.is_active) {
        setAuthMessage("هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة.");
        if (auth?.currentUser?.uid === user.uid) void firebaseSignOut(auth);
        return;
      }
      setMyName(profile.display_name || user.email?.split("@")[0] || "عضو وصل");
      setIsAdmin(profile.role === "admin");
    }, (error) => {
      setCallError(`تعذر تحديث صلاحيات الحساب: ${friendlyError(error)}`);
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (code.includes("permission-denied") && auth?.currentUser?.uid === user.uid) {
        void firebaseSignOut(auth);
      }
    });
  }, [user]);

  const updatePresence = useCallback(async (isOnline: boolean) => {
    if (!rtdb || !user) return;
    const statusRef = ref(rtdb, `status/${user.uid}/${presenceSession.current}`);
    const status = { state: isOnline ? "online" : "offline", last_changed: realtimeServerTimestamp() };
    try {
      if (isOnline) await onDisconnect(statusRef).set({
        state: "offline",
        last_changed: realtimeServerTimestamp(),
      });
      await set(statusRef, status);
      if (!isOnline) await onDisconnect(statusRef).cancel();
    } catch (error) {
      setCallError(`تعذر تحديث حالة الاتصال: ${friendlyError(error)}`);
    }
  }, [user]);

  useEffect(() => {
    if (!user) return;
    const updateVisibility = () => void updatePresence(document.visibilityState === "visible");
    updateVisibility();
    const heartbeat = window.setInterval(() => {
      if (document.visibilityState === "visible") void updatePresence(true);
    }, 30_000);
    document.addEventListener("visibilitychange", updateVisibility);
    window.addEventListener("pagehide", updateVisibility);
    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", updateVisibility);
      window.removeEventListener("pagehide", updateVisibility);
      void updatePresence(false);
    };
  }, [user, updatePresence]);

  useEffect(() => {
    const firestore = db;
    const clientAuth = auth;
    if (!user || !firestore || !clientAuth?.currentUser) return;
    const checkAccess = async () => {
      try {
        const snapshot = await getDoc(doc(firestore, "allowed_emails", user.email?.toLowerCase() ?? ""));
        if (!snapshot.exists() || !snapshot.data().is_active) {
          setAuthMessage("هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة.");
          await firebaseSignOut(clientAuth);
        }
      } catch (error) {
        setAuthMessage(`تعذر التحقق من صلاحية الدعوة: ${friendlyError(error)}`);
      }
    };
    const interval = window.setInterval(() => void checkAccess(), 30_000);
    document.addEventListener("visibilitychange", checkAccess);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", checkAccess);
    };
  }, [user]);

  useEffect(() => {
    if (!db || !user) return;
    const activeProfiles = query(
      collection(db, "profiles"),
      where("is_active", "==", true),
      orderBy("display_name"),
    );
    const profileUnsubscribe = onSnapshot(activeProfiles, (snapshot) => {
      const currentMembers = snapshot.docs
        .map((entry) => ({ ...(entry.data() as Omit<Member, "id">), id: entry.id }))
        .filter((member) => member.id !== user.uid);
      setMembers(currentMembers.map((member) => ({
        ...member,
        nickname: nicknameById.get(member.id),
      })));
      setOnlineIds(new Set(currentMembers.filter((member) => member.is_online).map((member) => member.id)));
    }, (error) => setCallError(`تعذر تحديث دليل الأعضاء: ${friendlyError(error)}`));
    const nicknameUnsubscribe = onSnapshot(query(
      collection(db, "custom_nicknames"),
      where("owner_id", "==", user.uid),
    ), (snapshot) => {
      const names = new Map(snapshot.docs.map((entry) => [
        entry.data().target_user_id as string,
        entry.data().nickname as string,
      ]));
      setNicknameById(names);
      setMembers((current) => current.map((member) => ({
        ...member,
        nickname: names.get(member.id),
      })));
    }, (error) => setCallError(`تعذر تحديث الأسماء الخاصة: ${friendlyError(error)}`));
    const logsUnsubscribe = onSnapshot(query(
      collection(db, "call_logs"),
      where("owner_id", "==", user.uid),
      orderBy("started_at", "desc"),
      limit(30),
    ), (snapshot) => {
      setLogs(snapshot.docs.map((entry) => mapCallLog(entry.id, entry.data())));
    }, (error) => setCallError(`تعذر تحديث سجل المكالمات: ${friendlyError(error)}`));
    const incomingQuery = query(
      collection(db, "calls"),
      where("callee_id", "==", user.uid),
      where("status", "==", "ringing"),
    );
    const incomingUnsubscribe = onSnapshot(incomingQuery, (snapshot) => {
      for (const change of snapshot.docChanges()) {
        const missed = change.doc.data();
        if (change.type !== "removed" || missed.status !== "missed") continue;
        const missedCaller = missed.caller_id as string;
        const callMode = missed.call_type === "video" ? "video" : "voice";
        const callStartedAt = timestampToIso(missed.created_at);
        void saveCallLog(
          change.doc.id,
          missedCaller,
          user.uid,
          callMode,
          "missed",
          callStartedAt,
          0,
        ).catch((error: unknown) => setCallError(`تعذر حفظ المكالمة الفائتة: ${friendlyError(error)}`));
      }
      const currentIncoming = incomingRef.current;
      if (currentIncoming && !snapshot.docs.some((entry) => entry.id === currentIncoming.callId)) {
        incomingRef.current = null;
        setIncoming(null);
      }
      if (callRef.current || incomingRef.current) return;
      const invite = snapshot.docs[0];
      if (!invite) return;
      const data = invite.data();
      const newIncoming = {
        callId: invite.id,
        from: data.caller_id as string,
        mode: data.call_type as CallMode,
        createdAt: timestampToIso(data.created_at),
      };
      incomingRef.current = newIncoming;
      setIncoming(newIncoming);
    }, (error) => setCallError(`تعذر استقبال المكالمات: ${friendlyError(error)}`));
    incomingCallsUnsubscribe.current = incomingUnsubscribe;
    let registeredUnsubscribe: Unsubscribe | null = null;
    if (isAdmin) {
      registeredUnsubscribe = onSnapshot(collection(db, "profiles"), (snapshot) => {
        setRegisteredEmails(new Set(snapshot.docs.map((entry) => String(entry.data().email).toLowerCase())));
      }, (error) => setCallError(`تعذر تحميل حالة الأعضاء المسجلين: ${friendlyError(error)}`));
    }
    return () => {
      profileUnsubscribe();
      nicknameUnsubscribe();
      logsUnsubscribe();
      incomingUnsubscribe();
      registeredUnsubscribe?.();
      incomingCallsUnsubscribe.current = null;
    };
  }, [user, isAdmin]);

  useEffect(() => {
    if (!call?.localStream || !videoRef.current) return;
    videoRef.current.srcObject = call.localStream;
    if (call.mode === "video") {
      videoRef.current.play().catch((error: unknown) => {
        setCallError(`تعذر تشغيل الكاميرا المحلية: ${friendlyError(error)}`);
      });
    }
  }, [call?.localStream, call?.mode]);
  useEffect(() => {
    if (!call?.remoteStream || !remoteVideoRef.current) return;
    remoteVideoRef.current.srcObject = call.remoteStream;
    remoteVideoRef.current.play().catch((error: unknown) => {
      setCallError(`تعذر تشغيل فيديو المكالمة: ${friendlyError(error)}`);
    });
  }, [call?.remoteStream]);
  useEffect(() => {
    if (call?.mode !== "voice" || !call.remoteStream || !audioRef.current) return;
    audioRef.current.srcObject = call.remoteStream;
    audioRef.current.play().catch((error: unknown) => {
      setCallError(`تعذر تشغيل صوت المكالمة: ${friendlyError(error)}`);
    });
  }, [call?.remoteStream, call?.mode]);
  useEffect(() => {
    if (
      !incoming
      || ringtoneMuted
      || (Capacitor.isNativePlatform() && nativeIncomingCallId === incoming.callId)
      || !("AudioContext" in window)
    ) return;
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "triangle";
    gain.gain.value = 0.0001;
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    void context.resume().catch((error: unknown) => {
      setCallError(`تعذر تشغيل تنبيه المكالمة: ${friendlyError(error)}`);
    });
    scheduleRingtone(context, oscillator, gain, ringtoneStyle);
    const interval = window.setInterval(
      () => scheduleRingtone(context, oscillator, gain, ringtoneStyle),
      ringtonePatterns[ringtoneStyle].repeatMs,
    );
    return () => {
      window.clearInterval(interval);
      oscillator.stop();
      void context.close();
    };
  }, [incoming, nativeIncomingCallId, ringtoneMuted, ringtoneStyle]);
  useEffect(() => {
    if (call?.status !== "active") return;
    const timer = window.setInterval(() => {
      if (callRef.current?.startedAt) setCallSeconds(Math.floor((Date.now() - callRef.current.startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [call?.status]);
  useEffect(() => {
    if (!call) {
      setSpeakerSupported(false);
      return;
    }
    if (Capacitor.isNativePlatform()) {
      setSpeakerSupported(true);
      return;
    }
    if (!("setSinkId" in HTMLMediaElement.prototype) || !navigator.mediaDevices?.enumerateDevices) {
      setSpeakerSupported(false);
      return;
    }
    navigator.mediaDevices.enumerateDevices().then((devices) => {
      setSpeakerSupported(devices.filter((device) => device.kind === "audiooutput").length > 1);
    }).catch((error: unknown) => {
      setCallError(`تعذر التحقق من مخرج الصوت: ${friendlyError(error)}`);
      setSpeakerSupported(false);
    });
  }, [call?.id]);
  useEffect(() => {
    if (call?.direction !== "outgoing" || call.status !== "ringing") return;
    const timeout = window.setTimeout(() => {
      if (callRef.current?.id === call.id) void finishCall(true, "missed");
    }, 45000);
    return () => window.clearTimeout(timeout);
  }, [call?.id, call?.direction, call?.status]);
  useEffect(() => {
    if (!call || call.status !== "connecting") return;
    const timeout = window.setTimeout(() => {
      if (callRef.current?.id === call.id && callRef.current.status === "connecting") {
        void finishCall(true, "missed");
      }
    }, 45_000);
    return () => window.clearTimeout(timeout);
  }, [call?.id, call?.status]);

  const filteredMembers = useMemo(() => members.filter((member) => {
    const value = `${displayName(member)} ${member.email}`.toLocaleLowerCase();
    return value.includes(search.toLocaleLowerCase());
  }), [members, search, displayName]);
  const activeCount = onlineIds.size;

  async function handleAuth(event: FormEvent) {
    event.preventDefault();
    if (!auth || !db) return;
    setAuthBusy(true);
    setAuthMessage("");
    authFlowInProgress.current = true;
    let signedInUser: User | null = null;
    let createdAccount = false;
    try {
      const cleanEmail = email.trim().toLowerCase();
      const credential = isRegister
        ? await createUserWithEmailAndPassword(auth, cleanEmail, password)
        : await signInWithEmailAndPassword(auth, cleanEmail, password);
      signedInUser = credential.user;
      createdAccount = isRegister;

      let invitationSnapshot;
      try {
        invitationSnapshot = await getDoc(doc(db, "allowed_emails", cleanEmail));
      } catch (error) {
        if (createdAccount) await deleteUser(credential.user);
        else await firebaseSignOut(auth);
        setUser(null);
        const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
        setAuthMessage(code.includes("permission-denied")
          ? "هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة لإضافته."
          : `تعذر التحقق من الدعوة: ${friendlyError(error)}`);
        return;
      }

      const invitation = invitationSnapshot.data() as Omit<AllowedEmail, "id"> | undefined;
      if (!invitationSnapshot.exists() || !invitation?.is_active) {
        setAuthMessage("هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة لإضافته.");
        if (createdAccount) await deleteUser(credential.user);
        else await firebaseSignOut(auth);
        setUser(null);
        return;
      }

      await setDoc(doc(db, "profiles", credential.user.uid), {
        email: cleanEmail,
        display_name: invitation.default_display_name,
        role: invitation.role,
        is_active: invitation.is_active,
        is_online: true,
        last_seen: serverTimestamp(),
      }, { merge: true });
      setUser(credential.user);
      setAuthReady(true);
    } catch (error) {
      if (signedInUser && auth.currentUser?.uid === signedInUser.uid) {
        try {
          await firebaseSignOut(auth);
        } catch (signOutError) {
          setAuthMessage(`تعذر تأمين الجلسة: ${friendlyError(signOutError)}`);
          return;
        }
      }
      setUser(null);
      const code = typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : "";
      setAuthMessage(createdAccount && code.includes("permission-denied")
        ? "هذا البريد الإلكتروني غير مصرح له بعد. تواصل مع مسؤول المجموعة لإضافته."
        : friendlyError(error));
    } finally {
      authFlowInProgress.current = false;
      setAuthBusy(false);
    }
  }

  async function enableCallNotifications() {
    if (!user || !db || !firebaseApp) return;
    setPushSetupBusy(true);
    setPushMessage("");
    setPushMessageError(false);
    try {
      if (Capacitor.isNativePlatform()) {
        await configureNativeCalls();
        const permissions = await CallKit.requestPermissions({ permissions: ["microphone", "notifications"] });
        if (permissions.microphone !== "granted") {
          throw new Error("اسمح لوصل باستخدام الميكروفون من إعدادات الجهاز حتى تعمل المكالمات.");
        }
        if (Capacitor.getPlatform() === "android") {
          if (permissions.notifications !== "granted") {
            throw new Error("اسمح بإشعارات المكالمات من إعدادات Android.");
          }
          const fullScreenPermission = await CallKit.canUseFullScreenIntent();
          if (!fullScreenPermission.value) await CallKit.openFullScreenIntentSettings();
        }
        const { token } = await CallKit.registerVoipToken();
        await saveNativeCallToken(user.uid, token);
        await CallKit.setAvailable({ available: true });
        setPushMessage(Capacitor.getPlatform() === "android"
          ? "تم تفعيل المكالمات الأصلية. اسمح بملء الشاشة من إعدادات Android لعرضها فوق التطبيقات."
          : "تم تفعيل استقبال المكالمات الأصلية عبر شاشة iPhone.");
        return;
      }
      if (!firebaseVapidKey) {
        throw new Error("أضف مفتاح VAPID إلى VITE_FIREBASE_VAPID_KEY في ملف .env ثم أعد تشغيل التطبيق.");
      }
      if (!import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID) {
        throw new Error("أضف VITE_FIREBASE_MESSAGING_SENDER_ID من إعدادات تطبيق Firebase.");
      }
      if (!("Notification" in window) || !("serviceWorker" in navigator)) {
        throw new Error("هذا المتصفح لا يدعم إشعارات المكالمات. جرّب Chrome أو ثبّت Wasl على الشاشة الرئيسية في iPhone.");
      }
      const permission = Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
      if (permission !== "granted") {
        throw new Error("لم يتم السماح بالإشعارات. فعّلها من إعدادات المتصفح ثم حاول مجدداً.");
      }
      if (!(await isMessagingSupported())) {
        throw new Error("إشعارات Firebase غير مدعومة في هذا المتصفح أو الجهاز.");
      }

      const workerUrl = new URL("/firebase-messaging-sw.js", window.location.origin);
      workerUrl.searchParams.set("apiKey", import.meta.env.VITE_FIREBASE_API_KEY);
      workerUrl.searchParams.set("authDomain", import.meta.env.VITE_FIREBASE_AUTH_DOMAIN);
      workerUrl.searchParams.set("projectId", import.meta.env.VITE_FIREBASE_PROJECT_ID);
      workerUrl.searchParams.set("messagingSenderId", import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID);
      workerUrl.searchParams.set("appId", import.meta.env.VITE_FIREBASE_APP_ID);
      const serviceWorkerRegistration = await navigator.serviceWorker.register(workerUrl.toString(), { scope: "/" });
      pushWorkerRegistration.current = serviceWorkerRegistration;
      const token = await getToken(getMessaging(firebaseApp), {
        vapidKey: firebaseVapidKey,
        serviceWorkerRegistration,
      });
      if (!token) throw new Error("تعذر إنشاء رمز الإشعارات. تحقق من إعدادات Firebase Cloud Messaging.");

      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
      const deviceId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      await setDoc(doc(db, "push_tokens", user.uid, "devices", deviceId), {
        owner_id: user.uid,
        token,
        platform: "web",
        updated_at: serverTimestamp(),
        user_agent: navigator.userAgent.slice(0, 300),
      }, { merge: true });
      localStorage.setItem(`wasl_push_token_${user.uid}`, deviceId);
      setPushTokenId(deviceId);
      setPushEnabled(true);
      setPushMessage("تم تفعيل إشعارات المتصفح. عند إغلاق وصل يظهر إشعار عادي فقط؛ الشاشة فوق التطبيقات تحتاج نسخة أندرويد الأصلية.");
    } catch (error) {
      setPushMessageError(true);
      setPushMessage(`تعذر تفعيل التنبيهات: ${friendlyError(error)}`);
    } finally {
      setPushSetupBusy(false);
    }
  }

  function changeRingtone(style: RingtoneStyle) {
    setRingtoneStyle(style);
    localStorage.setItem("wasl-ringtone", style);
  }

  function selectRingtone(value: string) {
    if (value === "wasl" || value === "classic" || value === "soft") {
      changeRingtone(value);
    }
  }

  function previewRingtone() {
    try {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "triangle";
      gain.gain.value = 0.0001;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      scheduleRingtone(context, oscillator, gain, ringtoneStyle);
      void context.resume().then(() => {
        window.setTimeout(() => {
          oscillator.stop();
          void context.close();
        }, ringtonePatterns[ringtoneStyle].repeatMs);
      }).catch((error: unknown) => {
        setCallError(`تعذر تجربة الرنة: ${friendlyError(error)}`);
        oscillator.stop();
        void context.close();
      });
    } catch (error) {
      setCallError(`تعذر تجربة الرنة: ${friendlyError(error)}`);
    }
  }

  async function signOut() {
    await updatePresence(false);
    if (user && db && firebaseApp) {
      try {
        if (Capacitor.isNativePlatform()) {
          const storageKey = `wasl_native_push_token_${user.uid}`;
          const deviceId = pushTokenId || localStorage.getItem(storageKey);
          if (deviceId) await deleteDoc(doc(db, "push_tokens", user.uid, "devices", deviceId));
          await CallKit.setAvailable({ available: false });
          await CallKit.unregisterVoipToken();
          localStorage.removeItem(storageKey);
        } else {
          const deviceId = pushTokenId || localStorage.getItem(`wasl_push_token_${user.uid}`);
          if (deviceId) await deleteDoc(doc(db, "push_tokens", user.uid, "devices", deviceId));
          await deleteToken(getMessaging(firebaseApp));
          localStorage.removeItem(`wasl_push_token_${user.uid}`);
          pushWorkerRegistration.current = null;
        }
        setPushTokenId("");
        setPushEnabled(false);
      } catch (error) {
        setPushMessage(`تعذر إزالة تسجيل الإشعارات من هذا الجهاز: ${friendlyError(error)}`);
      }
    }
    if (auth) await firebaseSignOut(auth);
    setPage("home");
  }

  async function saveNickname(event: FormEvent) {
    event.preventDefault();
    if (!db || !user || !nicknameMember) return;
    const nickname = nicknameDraft.trim();
    try {
      const nicknameRef = doc(db, "custom_nicknames", `${user.uid}_${nicknameMember.id}`);
      if (nickname) {
        await setDoc(nicknameRef, {
          owner_id: user.uid,
          target_user_id: nicknameMember.id,
          nickname,
          updated_at: serverTimestamp(),
        });
      } else {
        await deleteDoc(nicknameRef);
      }
      setMembers((current) => current.map((member) => member.id === nicknameMember.id
        ? { ...member, nickname: nickname || undefined }
        : member));
      setNicknameById((current) => {
        const next = new Map(current);
        if (nickname) next.set(nicknameMember.id, nickname);
        else next.delete(nicknameMember.id);
        return next;
      });
      setNicknameMember(null);
    } catch (error) {
      setAuthMessage(`تعذر حفظ الاسم: ${friendlyError(error)}`);
    }
  }

  async function addAllowedEmail(event: FormEvent) {
    event.preventDefault();
    if (!db) return;
    setAdminError("");
    const cleanEmail = newEmail.trim().toLowerCase();
    if (!cleanEmail) return;
    try {
      const profileQuery = await getDocs(query(collection(db, "profiles"), where("email", "==", cleanEmail), limit(1)));
      const batch = writeBatch(db);
      const displayName = newName.trim() || cleanEmail.split("@")[0];
      batch.set(doc(db, "allowed_emails", cleanEmail), {
        email: cleanEmail,
        role: newRole,
        default_display_name: displayName,
        is_active: true,
        created_at: serverTimestamp(),
      });
      const profile = profileQuery.docs[0];
      if (profile) batch.update(profile.ref, { display_name: displayName, role: newRole, is_active: true });
      await batch.commit();
      setNewEmail("");
      setNewName("");
      setNewRole("member");
      await loadAllowlist();
    } catch (error) {
      setAdminError(`تعذر إضافة الدعوة: ${friendlyError(error)}`);
    }
  }

  async function editAllowedEmail(item: AllowedEmail) {
    const nextName = window.prompt("الاسم الافتراضي للعضو", item.default_display_name);
    if (nextName === null || !nextName.trim()) return;
    await updateAllowedEmail(item, { default_display_name: nextName.trim() });
  }

  async function setAllowedRole(item: AllowedEmail, role: "admin" | "member") {
    if (role === item.role) return;
    await updateAllowedEmail(item, { role });
  }

  async function toggleAllowedEmail(item: AllowedEmail) {
    await updateAllowedEmail(item, { is_active: !item.is_active });
  }

  async function updateAllowedEmail(item: AllowedEmail, changes: Partial<AllowedEmail>) {
    if (!db) return;
    try {
      const profileQuery = await getDocs(query(
        collection(db, "profiles"),
        where("email", "==", item.email),
        limit(1),
      ));
      const batch = writeBatch(db);
      const allowedChanges: Record<string, unknown> = {};
      if (changes.default_display_name !== undefined) allowedChanges.default_display_name = changes.default_display_name;
      if (changes.role !== undefined) allowedChanges.role = changes.role;
      if (changes.is_active !== undefined) allowedChanges.is_active = changes.is_active;
      batch.update(doc(db, "allowed_emails", item.id), allowedChanges);
      const profile = profileQuery.docs[0];
      if (profile) {
        const profileChanges: Record<string, unknown> = {};
        if (changes.default_display_name !== undefined) profileChanges.display_name = changes.default_display_name;
        if (changes.role !== undefined) profileChanges.role = changes.role;
        if (changes.is_active !== undefined) {
          profileChanges.is_active = changes.is_active;
          if (!changes.is_active) {
            profileChanges.is_online = false;
            profileChanges.last_seen = serverTimestamp();
          }
        }
        batch.update(profile.ref, profileChanges);
      }
      await batch.commit();
      await loadAllowlist();
    } catch (error) {
      setAdminError(`تعذر تحديث الدعوة: ${friendlyError(error)}`);
    }
  }

  async function removeAllowedEmail(item: AllowedEmail) {
    if (!window.confirm(`إزالة ${item.email} من قائمة الدعوات؟`)) return;
    if (!db) return;
    try {
      const profileQuery = await getDocs(query(
        collection(db, "profiles"),
        where("email", "==", item.email),
        limit(1),
      ));
      const batch = writeBatch(db);
      batch.delete(doc(db, "allowed_emails", item.id));
      const profile = profileQuery.docs[0];
      if (profile) {
        batch.update(profile.ref, {
          is_active: false,
          is_online: false,
          last_seen: serverTimestamp(),
        });
      }
      await batch.commit();
      await loadAllowlist();
    } catch (error) {
      setAdminError(`تعذر إزالة البريد: ${friendlyError(error)}`);
    }
  }

  async function setupPeer(active: ActiveCall) {
    if (!db || !user) throw new Error("تعذر تهيئة الاتصال.");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: active.mode === "video",
    });
    callRef.current = { ...active, localStream: stream };
    setCall((current) => current ? { ...current, localStream: stream } : current);
    const peer = new RTCPeerConnection(getRtcConfiguration());
    peerConnection.current = peer;
    pendingCandidates.current = [];
    const firestoreCall = doc(db, "calls", active.id);
    const ownCandidates = active.direction === "outgoing" ? "caller_candidates" : "callee_candidates";
    const remoteCandidates = active.direction === "outgoing" ? "callee_candidates" : "caller_candidates";
    const seenCandidates = new Set<string>();
    stream.getTracks().forEach((track) => peer.addTrack(track, stream));
    peer.ontrack = (event) => {
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      setCall((current) => current ? { ...current, remoteStream: remote } : current);
    };
    peer.onicecandidate = (event) => {
      if (!event.candidate) return;
      void addDoc(collection(firestoreCall, ownCandidates), event.candidate.toJSON())
        .catch((error: unknown) => setCallError(`تعذر إرسال بيانات الشبكة: ${friendlyError(error)}`));
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "connected") {
        const startedAt = Date.now();
        if (callRef.current) callRef.current = { ...callRef.current, status: "active", startedAt };
        setCall((current) => current ? { ...current, status: "active", startedAt } : current);
        if (Capacitor.isNativePlatform()) {
          void CallKit.setCallActive({ callId: active.id })
            .catch((error: unknown) => setCallError(`تعذر تحديث حالة المكالمة في النظام: ${friendlyError(error)}`));
        }
      }
      if (peer.connectionState === "failed") {
        setCallError("انقطع الاتصال. تحقق من الشبكة أو إعدادات TURN.");
        void finishCall(true, callRef.current?.status === "active" ? "completed" : "missed");
      } else if (peer.connectionState === "disconnected") {
        window.setTimeout(() => {
          if (peerConnection.current !== peer || peer.connectionState !== "disconnected") return;
          setCallError("انقطع الاتصال. تحقق من الشبكة أو إعدادات TURN.");
          void finishCall(true, callRef.current?.status === "active" ? "completed" : "missed");
        }, 10_000);
      }
    };
    const flushCandidates = async () => {
      const currentPeer = peerConnection.current;
      if (!currentPeer?.remoteDescription) return;
      for (const candidate of pendingCandidates.current) await currentPeer.addIceCandidate(candidate);
      pendingCandidates.current = [];
    };
    const callUnsubscribe = onSnapshot(firestoreCall, async (snapshot) => {
      const data = snapshot.data();
      const currentPeer = peerConnection.current;
      if (!data || !currentPeer || callRef.current?.id !== active.id) return;
      try {
        if (data.status === "rejected" || data.status === "missed") {
          await finishCall(false, data.status === "rejected" ? "declined" : "missed");
          return;
        }
        if (data.status === "ended") {
          await finishCall(false, "completed");
          return;
        }
        if (active.direction === "outgoing" && data.status === "accepted" && !currentPeer.localDescription) {
          const offer = await currentPeer.createOffer();
          await currentPeer.setLocalDescription(offer);
          await updateDoc(firestoreCall, { offer: { type: offer.type, sdp: offer.sdp } });
        } else if (active.direction === "incoming" && data.offer && !currentPeer.remoteDescription) {
          await currentPeer.setRemoteDescription(data.offer as RTCSessionDescriptionInit);
          await flushCandidates();
          const answer = await currentPeer.createAnswer();
          await currentPeer.setLocalDescription(answer);
          await updateDoc(firestoreCall, {
            answer: { type: answer.type, sdp: answer.sdp },
            status: "connecting",
          });
          setCall((current) => current ? { ...current, status: "connecting" } : current);
        } else if (active.direction === "outgoing" && data.answer && !currentPeer.remoteDescription) {
          await currentPeer.setRemoteDescription(data.answer as RTCSessionDescriptionInit);
          await flushCandidates();
          setCall((current) => current ? { ...current, status: "connecting" } : current);
        }
      } catch (error) {
        setCallError(`تعذر إنشاء الاتصال: ${friendlyError(error)}`);
      }
    });
    const candidateUnsubscribe = onSnapshot(collection(firestoreCall, remoteCandidates), (snapshot) => {
      for (const change of snapshot.docChanges()) {
        if (change.type !== "added" || seenCandidates.has(change.doc.id)) continue;
        seenCandidates.add(change.doc.id);
        const candidate = change.doc.data() as RTCIceCandidateInit;
        if (peerConnection.current?.remoteDescription) {
          void peerConnection.current.addIceCandidate(candidate).catch((error: unknown) => {
            setCallError(`تعذر استقبال بيانات الشبكة: ${friendlyError(error)}`);
          });
        } else {
          pendingCandidates.current.push(candidate);
        }
      }
    }, (error) => setCallError(`تعذر استقبال بيانات الشبكة: ${friendlyError(error)}`));
    callUnsubscribes.current = [callUnsubscribe, candidateUnsubscribe];
    return stream;
  }

  async function startCall(member: Member, mode: CallMode) {
    if (!db || !user) return;
    const active: ActiveCall = {
      id: crypto.randomUUID(), peer: member, mode, direction: "outgoing", status: "ringing",
      createdAt: new Date().toISOString(),
      muted: false, cameraEnabled: mode === "video",
    };
    callRef.current = active;
    setCall(active);
    setSpeakerOn(true);
    setCallSeconds(0);
    setCallError("");
    try {
      await setDoc(doc(db, "calls", active.id), {
        caller_id: user.uid,
        callee_id: member.id,
        call_type: mode,
        status: "ringing",
        created_at: serverTimestamp(),
      });
      if (Capacitor.isNativePlatform()) {
        await configureNativeCalls();
        await CallKit.startCall({
          callId: active.id,
          calleeName: displayName(member),
          handle: member.email,
          hasVideo: mode === "video",
        });
      }
      const stream = await setupPeer(active);
      if (callRef.current?.id !== active.id) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      setCall((current) => current ? { ...current, localStream: stream } : current);
    } catch (error) {
      setCallError(friendlyError(error));
      await finishCall(false, "missed");
    }
  }

  async function acceptCall(fromNative = false) {
    if (!incoming || !db || !user) return;
    if (!fromNative && Capacitor.isNativePlatform() && nativeIncomingCallId === incoming.callId) {
      try {
        await CallKit.answerCall({ callId: incoming.callId });
        return;
      } catch (error) {
        setCallError(`تعذر الرد من شاشة المكالمة الأصلية: ${friendlyError(error)}`);
      }
    }
    const peer = members.find((member) => member.id === incoming.from);
    if (!peer) {
      setCallError("جارٍ تحميل بيانات المتصل. انتظر لحظة ثم حاول الرد مجدداً.");
      return;
    }
    const active: ActiveCall = {
      id: incoming.callId, peer, mode: incoming.mode, direction: "incoming", status: "connecting",
      createdAt: incoming.createdAt,
      muted: false, cameraEnabled: incoming.mode === "video",
    };
    callRef.current = active;
    setCall(active);
    setSpeakerOn(true);
    incomingRef.current = null;
    setIncoming(null);
    setNativeIncomingCallId(null);
    setCallSeconds(0);
    setCallError("");
    try {
      await updateDoc(doc(db, "calls", active.id), { status: "accepted" });
      const stream = await setupPeer(active);
      setCall((current) => current ? { ...current, localStream: stream } : current);
    } catch (error) {
      setCallError(friendlyError(error));
      setIncoming(null);
      if (db) {
        try {
          await updateDoc(doc(db, "calls", active.id), { status: "rejected" });
        } catch (declineError) {
          setCallError(`تعذر رفض المكالمة: ${friendlyError(declineError)}`);
        }
      }
      await finishCall(false, "declined");
    }
  }

  async function declineCall(fromNative = false) {
    const declined = incoming;
    if (
      declined
      && !fromNative
      && Capacitor.isNativePlatform()
      && nativeIncomingCallId === declined.callId
    ) {
      try {
        await CallKit.rejectCall({ callId: declined.callId });
        return;
      } catch (error) {
        setCallError(`تعذر الرفض من شاشة المكالمة الأصلية: ${friendlyError(error)}`);
      }
    }
    setIncoming(null);
    incomingRef.current = null;
    setNativeIncomingCallId(null);
    if (declined && user && db) {
      try {
        await updateDoc(doc(db, "calls", declined.callId), { status: "rejected" });
        await saveCallLog(declined.callId, declined.from, user.uid, declined.mode, "declined", declined.createdAt, 0);
      } catch (error) {
        setCallError(`تعذر رفض المكالمة: ${friendlyError(error)}`);
      }
    }
  }

  async function saveCallLog(
    callId: string,
    callerId: string,
    calleeId: string,
    mode: CallMode,
    status: CallLog["status"],
    startedAt: string,
    duration: number,
  ) {
    if (!db || !user) return;
    const log: CallLog = {
      id: `${callId}_${user.uid}`,
      owner_id: user.uid,
      caller_id: callerId,
      callee_id: calleeId,
      call_type: mode,
      status,
      started_at: startedAt,
      duration_seconds: duration,
    };
    await setDoc(doc(db, "call_logs", log.id), {
      ...log,
      started_at: Timestamp.fromDate(new Date(startedAt)),
      created_at: serverTimestamp(),
    }, { merge: true });
    setLogs((current) => [log, ...current.filter((entry) => entry.id !== log.id)]
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
      .slice(0, 30));
  }

  async function finishCall(
    notify = true,
    status: CallLog["status"] = "completed",
    fromNative = false,
  ) {
    const active = callRef.current;
    if (!active) return;
    callRef.current = null;
    setNativeIncomingCallId(null);
    if (Capacitor.isNativePlatform() && !fromNative) {
      try {
        await CallKit.reportEndCall({
          callId: active.id,
          reason: status === "missed"
            ? CallEndReason.Missed
            : status === "declined"
              ? CallEndReason.DeclinedElsewhere
              : CallEndReason.RemoteEnded,
        });
      } catch (error) {
        if (notify) setCallError(`تعذر إنهاء شاشة المكالمة الأصلية: ${friendlyError(error)}`);
      }
    }
    if (db) {
      try {
        await updateDoc(doc(db, "calls", active.id), {
          status: status === "declined" ? "rejected" : status === "missed" ? "missed" : "ended",
          ended_at: serverTimestamp(),
        });
      } catch (error) {
        if (notify) setCallError(`تعذر تحديث حالة المكالمة: ${friendlyError(error)}`);
      }
    }
    peerConnection.current?.close();
    peerConnection.current = null;
    active.localStream?.getTracks().forEach((track) => track.stop());
    callUnsubscribes.current.forEach((unsubscribe) => unsubscribe());
    callUnsubscribes.current = [];
    pendingCandidates.current = [];
    setCall(null);
    if (user && db) {
      const duration = active.startedAt ? Math.floor((Date.now() - active.startedAt) / 1000) : 0;
      const finalStatus = active.status === "active" ? "completed" : status === "completed" ? "missed" : status;
      try {
        await saveCallLog(
          active.id,
          active.direction === "outgoing" ? user.uid : active.peer.id,
          active.direction === "outgoing" ? active.peer.id : user.uid,
          active.mode,
          finalStatus,
          active.createdAt,
          duration,
        );
      } catch (error) {
        setCallError(`تعذر حفظ سجل المكالمة: ${friendlyError(error)}`);
      }
    }
  }

  function toggleMute() {
    if (!call) return;
    const muted = !call.muted;
    call.localStream?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
    setCall({ ...call, muted });
    if (Capacitor.isNativePlatform()) {
      void CallKit.setMuted({ callId: call.id, muted })
        .catch((error: unknown) => setCallError(`تعذر مزامنة كتم الصوت مع النظام: ${friendlyError(error)}`));
    }
  }

  function toggleCamera() {
    if (!call) return;
    const cameraEnabled = !call.cameraEnabled;
    call.localStream?.getVideoTracks().forEach((track) => { track.enabled = cameraEnabled; });
    setCall({ ...call, cameraEnabled });
  }

  async function toggleSpeaker() {
    if (!call || !speakerSupported) return;
    try {
      if (Capacitor.isNativePlatform()) {
        const on = !speakerOn;
        await CallKit.setSpeaker({ callId: call.id, on });
        setSpeakerOn(on);
        return;
      }
      const outputs = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audiooutput");
      const nextOutput = speakerOn
        ? outputs.find((device) => device.deviceId !== "default")
        : outputs.find((device) => device.deviceId === "default");
      if (!nextOutput) {
        setCallError("تعذر العثور على مخرج صوت بديل.");
        return;
      }
      const mediaElements = [audioRef.current, remoteVideoRef.current].filter(
        (element): element is SinkSelectableMedia => Boolean(element && "setSinkId" in element),
      );
      await Promise.all(mediaElements.map((element) => element.setSinkId(nextOutput.deviceId)));
      setSpeakerOn(!speakerOn);
    } catch (error) {
      setCallError(`تعذر تغيير مخرج الصوت: ${friendlyError(error)}`);
    }
  }

  function formatDuration(seconds: number) {
    return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  }

  if (!auth || !db || !rtdb) {
    return (
      <main className="setup-screen" dir="rtl">
        <div className="setup-card">
          <div className="brand-mark brand-wordmark"><img src="/wasl-logo-transparent.png" alt="وصل WASL" /></div>
          <span className="eyebrow">وصل · مساحة خاصة</span>
          <h1>قريبون، أينما كنتم.</h1>
          <p>أضف بيانات مشروع Firebase لتفعيل تسجيل الدخول والمكالمات الخاصة.</p>
          <div className="setup-instructions">
            <code>VITE_FIREBASE_API_KEY</code>
            <code>VITE_FIREBASE_PROJECT_ID</code>
          </div>
          <p className="muted small">انسخ <b>.env.example</b> إلى <b>.env</b> ثم أضف القيم من إعدادات مشروعك.</p>
        </div>
      </main>
    );
  }

  if (!authReady) return <div className="loading-screen" dir="rtl"><div className="spinner" /><span>لحظة من فضلك...</span></div>;

  if (!user) {
    return (
      <main className="auth-page" dir="rtl">
        <div className="auth-decoration decoration-one" />
        <div className="auth-decoration decoration-two" />
        <header className="auth-brand"><div className="brand-mark brand-wordmark"><img src="/wasl-logo-transparent.png" alt="وصل WASL" /></div><small>مساحتكم الخاصة</small></header>
        <section className="auth-card">
          <div className="welcome-icon"><Sparkles size={21} /></div>
          <p className="eyebrow">{isRegister ? "انضم إلى دائرتك" : "أهلاً بعودتك"}</p>
          <h1>{isRegister ? "ابدأ رحلتك مع وصل" : "قريبون، أينما كنتم."}</h1>
          <p className="auth-subtitle">مكان خاص يجمعكم بمن تحبون، بصوت وصورة.</p>
          <form onSubmit={handleAuth} className="auth-form">
            <label htmlFor="email">البريد الإلكتروني</label>
            <input id="email" type="email" autoComplete="email" placeholder="name@example.com" value={email} onChange={(event) => setEmail(event.target.value)} required />
            <label htmlFor="password">كلمة المرور</label>
            <input id="password" type="password" autoComplete={isRegister ? "new-password" : "current-password"} placeholder="٨ أحرف على الأقل" value={password} onChange={(event) => setPassword(event.target.value)} minLength={8} required />
            {authMessage && <div className="alert-message" role="alert">{authMessage}</div>}
            <button type="submit" className="button button-primary auth-submit" disabled={authBusy}>{authBusy ? "جارٍ التحقق..." : isRegister ? "إنشاء حساب" : "تسجيل الدخول"}<ArrowLeft size={17} /></button>
          </form>
          <div className="auth-switch">{isRegister ? "لديك حساب بالفعل؟" : "ليس لديك حساب بعد؟"} <button onClick={() => { setIsRegister(!isRegister); setAuthMessage(""); }}>{isRegister ? "تسجيل الدخول" : "إنشاء حساب"}</button></div>
          <div className="invite-note"><ShieldCheck size={16} /><span>وصل مساحة خاصة بالدعوات فقط. يجب أن يضيفك المسؤول أولاً.</span></div>
        </section>
        <footer className="auth-footer"><span>صُممت لتبقيكم على تواصل</span><span>خصوصية تامة · دعوات خاصة</span></footer>
      </main>
    );
  }

  if (!myName && !authMessage) return <div className="loading-screen" dir="rtl"><div className="spinner" /><span>نجهّز مساحتك...</span></div>;

  return (
    <div className="app-shell" dir="rtl">
      <aside className="sidebar">
        <a className="brand-lockup" href="#" onClick={(event) => { event.preventDefault(); setPage("home"); }}>
          <picture className="brand-picture"><source media="(max-width: 700px)" srcSet="/icon-192.png" /><img src="/wasl-logo-transparent.png" alt="وصل WASL" /></picture><span className="brand-caption">مساحتكم الخاصة</span>
        </a>
        <div className="side-label">مساحتك</div>
        <nav className="side-nav">
          <button className={`nav-item ${page === "home" ? "selected" : ""}`} onClick={() => setPage("home")}><Users size={18} /><span>الأعضاء</span><span className="nav-count">{members.length}</span></button>
          <button className={`nav-item ${page === "recents" ? "selected" : ""}`} onClick={() => setPage("recents")}><Clock3 size={18} /><span>المكالمات الأخيرة</span></button>
          {isAdmin && <button className={`nav-item ${page === "admin" ? "selected" : ""}`} onClick={() => setPage("admin")}><Settings2 size={18} /><span>إدارة الدعوات</span></button>}
        </nav>
        <div className="sidebar-bottom">
          <div className="privacy-card"><div className="privacy-icon"><ShieldCheck size={17} /></div><strong>دائرتك، بأمان</strong><p>مساحة خاصة لا يدخلها إلا من تدعوهم.</p><span><span className="live-dot" /> {activeCount} متصل الآن</span></div>
          <div className="profile-row"><div className="avatar avatar-small">{initials(myName)}</div><div className="profile-meta"><strong>{myName}</strong><span>{isAdmin ? "مسؤول المجموعة" : "عضو في وصل"}</span></div><button className="icon-button logout-button" onClick={() => void signOut()} title="تسجيل الخروج"><LogOut size={17} /></button></div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div><span className="breadcrumb">وصل</span><span className="breadcrumb-separator">/</span><span>{page === "home" ? "الأعضاء" : page === "recents" ? "المكالمات الأخيرة" : "إدارة الدعوات"}</span></div>
          <div className="topbar-actions">
            <span className="online-indicator"><i /> {activeCount} متصل الآن</span>
            <button className="icon-button" title="المساعدة"><CircleHelp size={18} /></button>
            {!Capacitor.isNativePlatform() && <div className="ringtone-menu-anchor">
              <button className="icon-button" title="إعدادات الرنة" aria-label="إعدادات رنة المكالمات" aria-expanded={showRingtoneSettings} onClick={() => setShowRingtoneSettings(!showRingtoneSettings)}><Volume2 size={18} /></button>
              {showRingtoneSettings && <section className="ringtone-settings" aria-label="إعدادات رنة المكالمات">
                <strong>رنة المكالمات</strong>
                <label htmlFor="ringtone-style">اختر نغمتك</label>
                <select id="ringtone-style" value={ringtoneStyle} onChange={(event) => selectRingtone(event.currentTarget.value)}>
                  <option value="wasl">رنة وصل</option>
                  <option value="classic">كلاسيكية</option>
                  <option value="soft">هادئة</option>
                </select>
                <button className="button button-soft" onClick={previewRingtone}><Volume2 size={15} /> تجربة الرنة</button>
                <small>هذه الرنة تعمل عندما تكون صفحة وصل مفتوحة. عند الإغلاق يستخدم النظام نغمة الإشعار الافتراضية.</small>
              </section>}
            </div>}
            <button className={`icon-button notification-button ${pushEnabled ? "notifications-enabled" : ""}`} title={pushEnabled ? "تنبيهات المكالمات مفعّلة" : "تفعيل تنبيهات المكالمات"} aria-label={pushEnabled ? "تحديث تنبيهات المكالمات" : "تفعيل تنبيهات المكالمات"} disabled={pushSetupBusy} onClick={() => void enableCallNotifications()}><Bell size={18} /><i /></button>
          </div>
        </header>
        <div className="page-content">
          {pushMessage && <div className={`alert-message page-alert push-status ${pushMessageError ? "push-error" : ""}`} role={pushMessageError ? "alert" : "status"}>{pushMessage}<button onClick={() => setPushMessage("")} aria-label="إغلاق"><X size={15} /></button></div>}
          {page === "home" && <>
            <section className="welcome-banner">
              <div className="welcome-copy"><span className="eyebrow">مساحتك الآمنة</span><h1>أهلاً بك، {myName} <span className="wave">✦</span></h1><p>من تحبهم قريبون منك. ابدأ مكالمة واطمئن عليهم.</p><div className="banner-stats"><span><span className="live-dot" /> {activeCount} من الأعضاء متصلون</span><span className="stats-divider" /><span><Users size={15} /> {members.length} عضو في دائرتك</span></div></div>
              <div className="banner-art" aria-hidden="true"><div className="art-orbit orbit-one" /><div className="art-orbit orbit-two" /><div className="art-orbit orbit-three" /><div className="art-person person-back"><UserRound /></div><div className="art-person person-front"><Heart size={23} fill="currentColor" /></div><div className="art-sparkle sparkle-a">✦</div><div className="art-sparkle sparkle-b">✳</div></div>
            </section>
            <section className="directory-section">
              <div className="section-heading"><div><span className="eyebrow">دائرتك الخاصة</span><h2>أفراد العائلة والأصدقاء <span className="heading-count">{members.length}</span></h2><p>اختر شخصاً لتبدأ حديثاً لطيفاً</p></div><label className="search-field"><Search size={17} /><input placeholder="ابحث عن شخص..." value={search} onChange={(event) => setSearch(event.target.value)} /></label></div>
              {authMessage && <div className="alert-message page-alert">{authMessage}<button onClick={() => setAuthMessage("")}><X size={15} /></button></div>}
              {callError && <div className="alert-message page-alert">{callError}<button onClick={() => setCallError("")}><X size={15} /></button></div>}
              {filteredMembers.length ? <div className="member-grid">{filteredMembers.map((member, index) => {
                const online = onlineIds.has(member.id);
                return <article className="member-card" key={member.id}>
                  <div className="member-card-top"><button className="more-button" title="تعديل الاسم الذي يظهر لك" onClick={() => { setNicknameMember(member); setNicknameDraft(member.nickname ?? ""); }}><MoreHorizontal size={19} /></button><span className={`status-pill ${online ? "is-online" : ""}`}><i />{online ? "متصل الآن" : "غير متصل"}</span></div>
                  <div className="member-identity"><div className={`avatar avatar-${index % 5}`}>{initials(displayName(member))}<span className={`avatar-status ${online ? "is-online" : ""}`} /></div><h3>{displayName(member)}</h3><span>{member.nickname ? `الاسم الرسمي: ${member.display_name}` : member.email}</span></div>
                  <div className="member-actions"><button className="button button-soft" onClick={() => void startCall(member, "voice")}><Phone size={16} /> صوتية</button><button className="button button-dark" onClick={() => void startCall(member, "video")}><Video size={16} /> فيديو</button></div>
                </article>;
              })}</div> : <div className="empty-state"><div><Users size={25} /></div><strong>{members.length ? "لا توجد نتائج" : "أنت أول من وصل!"}</strong><p>{members.length ? "جرّب البحث باسم آخر." : "أضف أعضاء إلى قائمة الدعوات لتبدأ دائرتك بالتكوّن."}</p>{isAdmin && <button className="button button-primary" onClick={() => setPage("admin")}><Plus size={16} /> دعوة عضو</button>}</div>}
            </section>
            <footer className="content-footer"><span><ShieldCheck size={15} /> مكالماتك خاصة ومشفّرة أثناء النقل</span><span>صُممت بعناية، لتبقى القلوب قريبة <Heart size={13} fill="currentColor" /></span></footer>
          </>}

          {page === "recents" && <section className="content-panel"><div className="section-heading"><div><span className="eyebrow">سجل تواصلك</span><h2>المكالمات الأخيرة</h2><p>لحظاتكم معاً، في مكان واحد.</p></div></div>{logs.length ? <div className="recent-list">{logs.map((entry) => {
            const peerId = entry.caller_id === user.uid ? entry.callee_id : entry.caller_id;
            const peer = members.find((item) => item.id === peerId);
            const peerName = displayNameForId(peerId);
            const outgoing = entry.caller_id === user.uid;
            return <div className="recent-row" key={entry.id}><div className={`recent-type ${entry.status === "missed" ? "missed" : ""}`}>{outgoing ? <ArrowUpLeft size={18} /> : <ArrowDownLeft size={18} />}</div><div className={`avatar avatar-small avatar-${Math.abs(entry.id.length) % 5}`}>{initials(peerName)}</div><div className="recent-name"><strong>{peerName}</strong><span>{entry.status === "missed" ? "مكالمة فائتة" : outgoing ? "مكالمة صادرة" : "مكالمة واردة"} · {entry.call_type === "video" ? "فيديو" : "صوتية"}</span></div><div className="recent-time">{new Date(entry.started_at).toLocaleString("ar", { dateStyle: "medium", timeStyle: "short" })}</div><span className="recent-duration">{entry.duration_seconds ? formatDuration(entry.duration_seconds) : "—"}</span><button className="icon-button recent-call" title="إعادة الاتصال" onClick={() => peer && void startCall(peer, entry.call_type)}><PhoneCall size={17} /></button></div>;
          })}</div> : <div className="empty-state"><div><Clock3 size={24} /></div><strong>لا توجد مكالمات بعد</strong><p>ستظهر هنا مكالماتك القادمة مع أعضاء دائرتك.</p><button className="button button-primary" onClick={() => setPage("home")}>تصفّح الأعضاء <ArrowLeft size={16} /></button></div>}</section>}

          {page === "admin" && isAdmin && <section className="content-panel"><div className="section-heading admin-heading"><div><span className="eyebrow">إدارة وصل</span><h2>إدارة الدعوات</h2><p>أضف الأشخاص الذين ترغب بمشاركتهم مساحتك الخاصة.</p></div>          <div className="admin-member-count"><Users size={17} /><span>{registeredEmails.size} أعضاء مسجلون</span></div></div>
            {adminError && <div className="alert-message page-alert">{adminError}<button onClick={() => setAdminError("")}><X size={15} /></button></div>}
            <form className="invite-form" onSubmit={(event) => void addAllowedEmail(event)}><div className="invite-form-heading"><div className="invite-plus"><Plus size={19} /></div><div><strong>إضافة دعوة جديدة</strong><p>سيتمكن هذا البريد من إنشاء حساب والانضمام إلى وصل.</p></div></div><div className="invite-fields"><label><span>البريد الإلكتروني</span><input type="email" placeholder="name@example.com" value={newEmail} onChange={(event) => setNewEmail(event.target.value)} required /></label><label><span>الاسم الافتراضي <small>(اختياري)</small></span><input placeholder="مثال: محمد" value={newName} onChange={(event) => setNewName(event.target.value)} /></label><label><span>الدور</span><select value={newRole} onChange={(event) => setNewRole(event.target.value as "admin" | "member")}><option value="member">عضو</option><option value="admin">مسؤول</option></select></label><button type="submit" className="button button-primary"><Plus size={16} /> إضافة إلى الدعوات</button></div></form>
            <div className="allowlist-heading"><div><strong>قائمة الدعوات</strong><p>{allowlist.filter((item) => item.is_active).length} دعوات فعّالة · {allowlist.length} إجمالاً</p></div><button className="button button-soft refresh-button" onClick={() => void loadAllowlist()}>تحديث</button></div>
            <div className="allowlist-list">{allowlist.map((item) => {
              const isRegistered = registeredEmails.has(item.email.toLowerCase());
              return <div className={`allowlist-row ${!item.is_active ? "inactive-invite" : ""}`} key={item.id}>
                <div className="avatar avatar-small avatar-4">{initials(item.default_display_name || item.email)}</div>
                <div className="allowlist-person"><strong>{item.default_display_name}</strong><span>{item.email}</span></div>
                <span className={`member-state ${isRegistered ? "registered" : ""}`}><i />{isRegistered ? "مسجل" : "بانتظار التسجيل"}</span>
                <select className="role-select" aria-label={`صلاحية ${item.email}`} value={item.role} onChange={(event) => void setAllowedRole(item, event.target.value as "admin" | "member")}><option value="member">عضو</option><option value="admin">مسؤول</option></select>
                <button className="button button-soft invite-toggle" onClick={() => void toggleAllowedEmail(item)}>{item.is_active ? "تعطيل" : "تفعيل"}</button>
                <button className="icon-button" title="تعديل الاسم الافتراضي" onClick={() => void editAllowedEmail(item)}><Settings2 size={16} /></button>
                <button className="icon-button remove-button" title="إزالة الدعوة" onClick={() => void removeAllowedEmail(item)}><X size={17} /></button>
              </div>;
            })}</div>
          </section>}
        </div>
      </main>

      {nicknameMember && <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setNicknameMember(null); }}><form className="nickname-modal" onSubmit={(event) => void saveNickname(event)}><button type="button" className="modal-close icon-button" onClick={() => setNicknameMember(null)}><X size={18} /></button><div className="modal-icon"><UserRound size={20} /></div><span className="eyebrow">اسمك الخاص</span><h2>كيف تحب أن تنادي {nicknameMember.display_name}؟</h2><p>هذا الاسم يظهر لك وحدك، ولن يتغير لدى بقية الأعضاء.</p><input autoFocus value={nicknameDraft} onChange={(event) => setNicknameDraft(event.target.value)} placeholder={nicknameMember.display_name} maxLength={60} /><div className="modal-actions"><button type="button" className="button button-soft" onClick={() => setNicknameMember(null)}>إلغاء</button><button type="submit" className="button button-primary"><Check size={16} /> حفظ الاسم</button></div></form></div>}

      {incoming && (!Capacitor.isNativePlatform() || nativeIncomingCallId !== incoming.callId) && <div className="incoming-backdrop"><div className="incoming-card"><button className="ringtone-toggle icon-button" title={ringtoneMuted ? "تشغيل التنبيه" : "كتم التنبيه"} onClick={() => setRingtoneMuted(!ringtoneMuted)}>{ringtoneMuted ? <VolumeX size={18} /> : <Volume2 size={18} />}</button><div className="incoming-rings"><div className="avatar avatar-large">{initials(displayName(members.find((item) => item.id === incoming.from)))}</div><span /></div><span className="eyebrow">مكالمة {incoming.mode === "video" ? "فيديو" : "صوتية"} واردة</span><h2>{displayName(members.find((item) => item.id === incoming.from))}</h2><p>يتصل بك الآن...</p><div className="incoming-actions"><button className="call-control decline-control" onClick={() => void declineCall()}><PhoneOff size={20} /><span>رفض</span></button><button className="call-control accept-control" onClick={() => void acceptCall()}><Phone size={20} /><span>قبول</span></button></div></div></div>}

      {call && <div className={`call-screen ${call.mode === "video" ? "video-call" : ""}`}>
        <div className="call-top">
          <button className="icon-button call-back" onClick={() => void finishCall()}><ArrowDownLeft size={19} /></button>
          <div className="call-brand-status">
            <img src="/wasl-logo-on-dark.png" alt="وصل WASL" />
            <div><span className="eyebrow">{call.mode === "video" ? "مكالمة فيديو" : "مكالمة صوتية"}</span><span className="call-top-status">{call.status === "active" ? formatDuration(callSeconds) : call.status === "ringing" ? "جارٍ الاتصال..." : "جارٍ توصيل المكالمة..."}</span></div>
          </div>
          <button className="icon-button" title="خيارات المكالمة"><MoreHorizontal size={20} /></button>
        </div>
        <div className="call-stage">{call.mode === "video" && <video ref={remoteVideoRef} className="remote-video" autoPlay playsInline />}{call.mode === "video" && <video ref={videoRef} className="local-video" autoPlay muted playsInline />}{callError && <div className="call-inline-error" role="alert">{callError}</div>}{(!call.remoteStream || call.mode === "voice") && <><div className="call-avatar-wrap"><div className="call-avatar">{initials(displayName(call.peer))}</div><div className="call-pulse" /></div><h1>{displayName(call.peer)}</h1><p>{call.status === "active" ? formatDuration(callSeconds) : call.status === "ringing" ? "بانتظار الإجابة..." : "جاري ربط الاتصال..."}</p></>}</div>
        <div className="call-bottom"><div className="call-controls"><button className={`call-control ${call.muted ? "control-active" : ""}`} onClick={toggleMute}>{call.muted ? <MicOff /> : <Mic />}<span>{call.muted ? "إلغاء الكتم" : "كتم الصوت"}</span></button>{call.mode === "video" && <button className={`call-control ${!call.cameraEnabled ? "control-active" : ""}`} onClick={toggleCamera}>{call.cameraEnabled ? <Video /> : <VideoOff />}<span>{call.cameraEnabled ? "إيقاف الكاميرا" : "تشغيل الكاميرا"}</span></button>}{speakerSupported && <button className={`call-control ${!speakerOn ? "control-active" : ""}`} onClick={() => void toggleSpeaker()}>{speakerOn ? <Volume2 /> : <Headphones />}<span>{speakerOn ? "مكبر الصوت" : "مخرج بديل"}</span></button>}<button className="call-control end-control" onClick={() => void finishCall()}><PhoneOff /><span>إنهاء</span></button></div></div>
        <audio ref={audioRef} autoPlay />
      </div>}
      {incoming && !ringtoneMuted && <div className="ringtone-indicator" aria-label="تنبيه مكالمة واردة"><span /><span /><span /></div>}
    </div>
  );
}

export default App;
