import { createPrivateKey, sign as signBytes } from "node:crypto";
import { connect } from "node:http2";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { defineSecret, defineString } from "firebase-functions/params";
import { onValueWritten } from "firebase-functions/v2/database";
import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";

initializeApp();

const firestore = getFirestore();
const messaging = getMessaging();
const apnsKeyId = defineSecret("APNS_KEY_ID");
const apnsTeamId = defineSecret("APNS_TEAM_ID");
const apnsPrivateKey = defineSecret("APNS_PRIVATE_KEY");
const apnsBundleId = defineString("APNS_BUNDLE_ID", { default: "com.wasl.privatecalling" });
const apnsEnvironment = defineString("APNS_ENVIRONMENT", { default: "sandbox" });
const apnsSecrets = [apnsKeyId, apnsTeamId, apnsPrivateKey];

let cachedApnsToken = null;
let cachedApnsTokenExpiresAt = 0;

function getApnsProviderToken() {
  if (cachedApnsToken && Date.now() < cachedApnsTokenExpiresAt - 60_000) {
    return cachedApnsToken;
  }
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: apnsKeyId.value() })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ iss: apnsTeamId.value(), iat: Math.floor(Date.now() / 1000) }))
    .toString("base64url");
  const signingInput = `${header}.${claims}`;
  const privateKey = createPrivateKey(apnsPrivateKey.value().replace(/\\n/g, "\n"));
  const signature = signBytes("sha256", Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  cachedApnsToken = `${signingInput}.${signature}`;
  cachedApnsTokenExpiresAt = Date.now() + 50 * 60_000;
  return cachedApnsToken;
}

function nativeCallPayload(data) {
  if (data.event === "call_ended") {
    return { type: "call_ended", callId: data.callId };
  }
  const callerName = String(data.callerName || "عضو وصل");
  return {
    type: "incoming_call",
    callId: data.callId,
    callerName,
    handle: callerName,
    hasVideo: String(data.callType === "video"),
  };
}

async function sendApnsVoipPush(entry, payload) {
  const host = apnsEnvironment.value().toLowerCase() === "production"
    ? "https://api.push.apple.com"
    : "https://api.sandbox.push.apple.com";
  const authorization = `bearer ${getApnsProviderToken()}`;
  const session = connect(host);
  session.setTimeout(10_000, () => session.destroy(new Error("APNs connection timed out.")));
  return new Promise((resolve, reject) => {
    const request = session.request({
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(entry.token)}`,
      authorization,
      "apns-topic": `${apnsBundleId.value()}.voip`,
      "apns-push-type": "voip",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + 45),
      "apns-collapse-id": payload.callId,
    });
    let status = 0;
    let responseBody = "";
    request.on("response", (headers) => { status = Number(headers[":status"] ?? 0); });
    request.setEncoding("utf8");
    request.on("data", (chunk) => { responseBody += chunk; });
    request.on("end", () => {
      session.close();
      if (status === 410) {
        resolve(false);
      } else if (status >= 200 && status < 300) {
        resolve(true);
      } else {
        let reason = "";
        try {
          reason = JSON.parse(responseBody).reason ?? "";
        } catch {
          reason = responseBody.slice(0, 120);
        }
        reject(new Error(`APNs rejected the VoIP push (${status}${reason ? `: ${reason}` : ""}).`));
      }
    });
    request.on("error", (error) => {
      session.destroy();
      reject(error);
    });
    request.end(JSON.stringify({
      aps: { alert: payload.type === "incoming_call" ? "مكالمة واردة" : "انتهت المكالمة", "content-available": 1 },
      ...payload,
    }));
  });
}

async function sendFcmBatches(entries, data, platform) {
  for (let offset = 0; offset < entries.length; offset += 500) {
    const batch = entries.slice(offset, offset + 500);
    const result = await messaging.sendEachForMulticast({
      tokens: batch.map((entry) => entry.token),
      data,
      ...(platform === "android"
        ? { android: { priority: "high", ttl: 45_000 } }
        : { webpush: { headers: { Urgency: "high", TTL: "60" } } }),
    });
    const staleTokens = batch
      .filter((_, index) => {
        const errorCode = result.responses[index].error?.code;
        return errorCode === "messaging/registration-token-not-registered"
          || errorCode === "messaging/invalid-registration-token";
      })
      .map((entry) => entry.ref.delete());
    if (staleTokens.length > 0) await Promise.all(staleTokens);
    const failed = result.responses.filter((response) => !response.success);
    if (failed.length > 0) {
      console.error("FCM call-push delivery failures", {
        platform,
        failedCount: failed.length,
        errorCodes: [...new Set(failed.map((response) => response.error?.code ?? "unknown"))],
      });
    }
  }
}

async function sendToMember(uid, data, { webOnly = false, iosOnly = false, includeIos = true } = {}) {
  const tokenSnapshot = await firestore.collectionGroup("devices")
    .where("owner_id", "==", uid)
    .get();
  if (tokenSnapshot.empty) return;

  const tokens = tokenSnapshot.docs
    .map((tokenDoc) => ({
      ref: tokenDoc.ref,
      token: tokenDoc.get("token"),
      platform: tokenDoc.get("platform") ?? "web",
    }))
    .filter((entry) => typeof entry.token === "string" && entry.token.length > 0);
  if (tokens.length === 0) return;

  const webTokens = iosOnly ? [] : tokens.filter((entry) => entry.platform === "web");
  const androidTokens = webOnly || iosOnly ? [] : tokens.filter((entry) => entry.platform === "android");
  const iosTokens = webOnly || !includeIos ? [] : tokens.filter((entry) => entry.platform === "ios");
  const tasks = [];
  if (webTokens.length > 0) tasks.push(sendFcmBatches(webTokens, data, "web"));
  if (androidTokens.length > 0) {
    tasks.push(sendFcmBatches(androidTokens, nativeCallPayload(data), "android"));
  }
  if (iosTokens.length > 0) {
    const payload = nativeCallPayload(data);
    tasks.push(Promise.all(iosTokens.map(async (entry) => {
      const delivered = await sendApnsVoipPush(entry, payload);
      if (!delivered) await entry.ref.delete();
    })));
  }
  const results = await Promise.allSettled(tasks);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((result) => result.reason),
      `Push delivery failed for ${failures.length} platform(s).`,
    );
  }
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
  {
    document: "calls/{callId}",
    region: process.env.FUNCTION_REGION ?? "us-central1",
  },
  async (event) => {
    const call = event.data?.data();
    if (!call || call.status !== "ringing") return;

    await sendIncomingCallPush(call, event.params.callId, { includeIos: false });
  },
);

export const notifyIncomingIosCall = onDocumentCreated(
  {
    document: "calls/{callId}",
    region: process.env.FUNCTION_REGION ?? "us-central1",
    secrets: apnsSecrets,
  },
  async (event) => {
    const call = event.data?.data();
    if (!call || call.status !== "ringing") return;
    await sendIncomingCallPush(call, event.params.callId, { iosOnly: true });
  },
);

async function sendIncomingCallPush(call, callId, deliveryOptions) {
  const [callerProfile, privateName] = await Promise.all([
    firestore.collection("profiles").doc(call.caller_id).get(),
    firestore.collection("custom_nicknames").doc(`${call.callee_id}_${call.caller_id}`).get(),
  ]);
  const callerName = privateName.get("nickname")
    || callerProfile.get("display_name")
    || "عضو وصل";
  await sendToMember(call.callee_id, {
    event: "incoming_call",
    callId,
    callType: call.call_type === "video" ? "video" : "voice",
    callerName: String(callerName),
  }, deliveryOptions);
}

export const clearIncomingCallNotification = onDocumentUpdated(
  {
    document: "calls/{callId}",
    region: process.env.FUNCTION_REGION ?? "us-central1",
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || before.status === after.status) return;
    if (after.status === "accepted") {
      await sendToMember(after.callee_id, {
        event: "call_ended",
        callId: event.params.callId,
      }, { webOnly: true });
      return;
    }
    if (!["rejected", "ended", "missed"].includes(after.status)) return;

    const data = {
      event: "call_ended",
      callId: event.params.callId,
    };
    await Promise.all([
      sendToMember(after.callee_id, data, { includeIos: false }),
      sendToMember(after.caller_id, data, { includeIos: false }),
    ]);
  },
);

export const clearIncomingIosCallNotification = onDocumentUpdated(
  {
    document: "calls/{callId}",
    region: process.env.FUNCTION_REGION ?? "us-central1",
    secrets: apnsSecrets,
  },
  async (event) => {
    const before = event.data?.before.data();
    const after = event.data?.after.data();
    if (!before || !after || before.status === after.status) return;
    if (!["rejected", "ended", "missed"].includes(after.status)) return;

    const data = {
      event: "call_ended",
      callId: event.params.callId,
    };
    await Promise.all([
      sendToMember(after.callee_id, data, { iosOnly: true }),
      sendToMember(after.caller_id, data, { iosOnly: true }),
    ]);
  },
);

export const expireRingingCalls = onSchedule(
  {
    schedule: "every 1 minutes",
    region: process.env.FUNCTION_REGION ?? "us-central1",
  },
  async () => {
    const cutoff = Timestamp.fromMillis(Date.now() - 45_000);
    const expiredCalls = await firestore.collection("calls")
      .where("status", "==", "ringing")
      .where("created_at", "<=", cutoff)
      .limit(100)
      .get();

    await Promise.all(expiredCalls.docs.map((callDoc) => firestore.runTransaction(async (transaction) => {
      const current = await transaction.get(callDoc.ref);
      if (current.get("status") !== "ringing") return;

      const call = current.data();
      const updatedAt = FieldValue.serverTimestamp();
      transaction.update(callDoc.ref, {
        status: "missed",
        ended_at: updatedAt,
      });

      for (const ownerId of [call.caller_id, call.callee_id]) {
        const logId = `${callDoc.id}_${ownerId}`;
        transaction.set(firestore.collection("call_logs").doc(logId), {
          id: logId,
          owner_id: ownerId,
          caller_id: call.caller_id,
          callee_id: call.callee_id,
          call_type: call.call_type === "video" ? "video" : "voice",
          status: "missed",
          started_at: call.created_at ?? Timestamp.now(),
          duration_seconds: 0,
          created_at: updatedAt,
        }, { merge: true });
      }
    })));
  },
);
