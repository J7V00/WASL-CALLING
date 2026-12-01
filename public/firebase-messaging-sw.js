importScripts("https://www.gstatic.com/firebasejs/11.10.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/11.10.0/firebase-messaging-compat.js");

const config = new URL(self.location.href).searchParams;
firebase.initializeApp({
  apiKey: config.get("apiKey"),
  authDomain: config.get("authDomain"),
  projectId: config.get("projectId"),
  messagingSenderId: config.get("messagingSenderId"),
  appId: config.get("appId"),
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const data = payload.data ?? {};
  const callId = data.callId;
  if (data.event === "call_ended") {
    if (!callId) return;
    void self.registration.getNotifications({ tag: `wasl-call-${callId}` })
      .then((notifications) => notifications.forEach((notification) => notification.close()));
    return;
  }
  if (data.event !== "incoming_call" || !callId) return;

  const mode = data.callType === "video" ? "فيديو" : "صوتية";
  void self.registration.showNotification(`مكالمة ${mode} واردة`, {
    body: `يتصل بك ${data.callerName || "عضو وصل"}`,
    icon: "/icon-192.png",
    badge: "/favicon-32.png",
    tag: `wasl-call-${callId}`,
    renotify: true,
    requireInteraction: true,
    silent: false,
    dir: "rtl",
    lang: "ar",
    actions: [{ action: "open", title: "فتح وصل والرد" }],
    data: { callId },
    vibrate: [300, 150, 300, 150, 600],
  });
});

self.addEventListener("notificationclick", (event) => {
  const callId = event.notification.data?.callId;
  event.notification.close();
  if (!callId) return;
  const target = new URL(`/?incomingCall=${encodeURIComponent(callId)}`, self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        await client.focus();
        if ("navigate" in client) await client.navigate(target);
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
