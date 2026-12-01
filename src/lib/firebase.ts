import { getApp, getApps, initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import { getDatabase } from "firebase/database";
import { getFirestore } from "firebase/firestore";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  databaseURL: import.meta.env.VITE_FIREBASE_DATABASE_URL,
};

export const isFirebaseConfigured = Boolean(
  firebaseConfig.apiKey
  && firebaseConfig.authDomain
  && firebaseConfig.projectId
  && firebaseConfig.appId
  && firebaseConfig.databaseURL,
);

export const firebaseApp = isFirebaseConfigured
  ? getApps().length ? getApp() : initializeApp(firebaseConfig)
  : null;

export const auth = firebaseApp ? getAuth(firebaseApp) : null;
export const db = firebaseApp ? getFirestore(firebaseApp) : null;
export const rtdb = firebaseApp ? getDatabase(firebaseApp) : null;
export const firebaseVapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim() ?? "";

const turnUrls = (import.meta.env.VITE_TURN_URL ?? "")
  .split(",")
  .map((url: string) => url.trim())
  .filter(Boolean);
const turnUsername = import.meta.env.VITE_TURN_USERNAME?.trim();
const turnCredential = import.meta.env.VITE_TURN_CREDENTIAL?.trim();

export const turnConfigurationIncomplete = Boolean(
  turnUrls.length && (!turnUsername || !turnCredential),
);

export function getRtcConfiguration(): RTCConfiguration {
  const iceServers: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];

  if (turnUrls.length && turnUsername && turnCredential) {
    iceServers.push({
      urls: turnUrls,
      username: turnUsername,
      credential: turnCredential,
    });
  }

  return { iceServers, iceCandidatePoolSize: 2 };
}

export type Member = {
  id: string;
  email: string;
  display_name: string;
  role: "admin" | "member";
  is_online: boolean;
  last_seen: string | null;
  is_active: boolean;
  nickname?: string;
};

export type AllowedEmail = {
  id: string;
  email: string;
  role: "admin" | "member";
  default_display_name: string;
  is_active: boolean;
  created_at: string;
};

export type CallLog = {
  id: string;
  owner_id: string;
  caller_id: string;
  callee_id: string;
  call_type: "voice" | "video";
  status: "missed" | "declined" | "completed";
  started_at: string;
  duration_seconds: number;
};
