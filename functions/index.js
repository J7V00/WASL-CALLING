import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { onValueWritten } from "firebase-functions/v2/database";
import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";

initializeApp();

const firestore = getFirestore();
const messaging = getMessaging();

async function sendToMember(uid, data) {
  const tokenSnapshot = await firestore.collectionGroup("devices")
    .where("owner_id", "==", uid)
    .get();
  if (tokenSnapshot.empty) return;

  const tokens = tokenSnapshot.docs
    .map((tokenDoc) => ({ ref: tokenDoc.ref, token: tokenDoc.get("token") }))
    .filter((entry) => typeof entry.token === "string" && entry.token.length > 0);
  if (tokens.length === 0) return;

  const result = await messaging.sendEachForMulticast({
    tokens: tokens.map((entry) => entry.token),
    data,
    webpush: { headers: { Urgency: "high", TTL: "60" } },
  });
  const staleTokens = tokens
    .filter((_, index) => {
      const errorCode = result.responses[index].error?.code;
      return errorCode === "messaging/registration-token-not-registered"
        || errorCode === "messaging/invalid-registration-token";
    })
    .map((entry) => entry.ref.delete());
  if (staleTokens.length > 0) await Promise.all(staleTokens);
}

export const mirrorPresence = onValueWritten(
  { ref: "/status/{uid}", region: process.env.FUNCTION_REGION ?? "us-central1" },
  async (event) => {
    const uid = event.params.uid;
    const profileRef = firestore.collection("profiles").doc(uid);
    const profile = await profileRef.get();
    if (!profile.exists) return;

    const sessions = event.data.after.exists() ? event.data.after.val() : null;
    const hasOnlineSession = sessions && Object.values(sessions).some((session) => session?.state === "online");
    const isOnline = hasOnlineSession && profile.get("is_active") === true;
    if (profile.get("is_online") === isOnline) return;

    await profileRef.update({
      is_online: isOnline,
      last_seen: FieldValue.serverTimestamp(),
    });
  },
);

export const notifyIncomingCall = onDocumentCreated(
  { document: "calls/{callId}", region: process.env.FUNCTION_REGION ?? "us-central1" },
  async (event) => {
    const call = event.data?.data();
    if (!call || call.status !== "ringing") return;

    const [callerProfile, privateName] = await Promise.all([
      firestore.collection("profiles").doc(call.caller_id).get(),
      firestore.collection("custom_nicknames").doc(`${call.callee_id}_${call.caller_id}`).get(),
    ]);
    const callerName = privateName.get("nickname")
      || callerProfile.get("display_name")
      || "عضو وصل";
    await sendToMember(call.callee_id, {
      event: "incoming_call",
      callId: event.params.callId,
      callType: call.call_type === "video" ? "video" : "voice",
      callerName: String(callerName),
    });
  },
);

export const clearIncomingCallNotification = onDocumentUpdated(
  { document: "calls/{callId}", region: process.env.FUNCTION_REGION ?? "us-central1" },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || before.status === after.status) return;
    if (!["accepted", "rejected", "ended", "missed"].includes(after.status)) return;

    await sendToMember(after.callee_id, {
      event: "call_ended",
      callId: event.params.callId,
    });
  },
);
