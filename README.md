# وصل (Wasl)

Wasl is an invite-only, Arabic RTL voice and video calling app. It uses Firebase Email/Password Authentication, Cloud Firestore, Realtime Database presence, and WebRTC. Audio and video stay peer-to-peer; Firebase carries call signaling and metadata only.

## Firebase project setup

1. Create a Firebase project and register a Web app. Enable **Authentication → Sign-in method → Email/Password**.
2. Create a Cloud Firestore database and a Realtime Database. Record the Realtime Database URL shown in its console (including its region). Under **Project settings → Cloud Messaging**, generate a **Web Push certificate** key pair and copy the public key (VAPID key). Confirm Firebase Cloud Messaging is enabled.
3. Copy `.env.example` to `.env` and fill in the Web app config values:

   ```sh
   cp .env.example .env
   ```

   `VITE_FIREBASE_DATABASE_URL` must exactly match the Realtime Database URL and `VITE_FIREBASE_VAPID_KEY` is the public Web Push certificate key. Client config values are public; do not put service-account keys or other server secrets in `.env`.
4. Install the Firebase CLI, sign in, and select the project:

   ```sh
   npm install
   npx firebase-tools login
   npx firebase-tools use --add
   ```

5. Deploy Firestore rules/indexes, RTDB rules, and the presence mirror:

   ```sh
   npx firebase-tools deploy --only firestore:rules,firestore:indexes,database,functions
   ```

   The Realtime Database instance and Cloud Functions must use compatible regions. If the RTDB is not in `us-central1`, change the `region` in `functions/index.js` to match before deploying. Deploying Cloud Functions requires a Firebase project on the Blaze plan.
6. In **Firestore Data**, bootstrap the first admin by creating a document in `allowed_emails`. Use the lowercase email as the document ID, with fields:

   Add these fields: `email` (string, same lowercase address), `role` (`admin`), `default_display_name` (string), and `is_active` (boolean). `created_at` may be added as a Firestore timestamp.

   Create additional invites through the Admin screen once the owner has registered and signed in. Users must create an account with an email already in this active allowlist. If an account is created for an unauthorized email, Wasl immediately attempts to delete it and signs out.
7. Start the app:

   ```sh
   npm run dev
   ```

   For production, serve the app over HTTPS; browsers require a secure context for camera and microphone access.
8. For Render hosting, push the project to GitHub and create a **Static Site** in Render from that repository. The included [`render.yaml`](./render.yaml) builds with `npm install && npm run build`, publishes `dist`, and rewrites app routes. Add the listed `VITE_FIREBASE_*` variables and VAPID key in Render's environment settings. After Render provides the site URL, add its domain (without `https://`) under **Authentication → Settings → Authorized domains** in Firebase Console. Firebase Functions still need to be deployed separately using the Firebase CLI command above.

## Configuration

Required Vite variables are listed in `.env.example`:

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_MESSAGING_SENDER_ID` — required for background notifications
- `VITE_FIREBASE_APP_ID`
- `VITE_FIREBASE_DATABASE_URL`
- `VITE_FIREBASE_VAPID_KEY` — required for background call notifications; get it from **Project settings → Cloud Messaging → Web Push certificates**

`VITE_FIREBASE_STORAGE_BUCKET` is optional for the current app. For improved connectivity through restrictive NATs/firewalls, configure a TURN service:

- `VITE_TURN_URL`: one or more comma-separated TURN URLs
- `VITE_TURN_USERNAME`
- `VITE_TURN_CREDENTIAL`

TURN credentials are delivered to web clients, so use short-lived credentials from a trusted credential service for production. The app always includes Google STUN servers; STUN alone cannot guarantee connectivity on all networks.

## Background incoming-call notifications

Each user must sign in on each device, press the bell button in Wasl, and allow notifications. This saves an FCM token under `push_tokens/{uid}/devices/{deviceId}`. The `notifyIncomingCall` Cloud Function sends a data-only push when a Firestore call is created; the service worker shows a notification and opens Wasl when tapped. The notification uses the recipient's private nickname for the caller when available. `clearIncomingCallNotification` dismisses it when the call is answered, rejected, ended, or missed. Deploy both functions with the Firebase CLI command above.

Use the site over HTTPS. On iPhone/iPad, open Wasl in Safari, use **Share → Add to Home Screen**, launch the installed Wasl app, sign in, and allow notifications; background Web Push on iOS requires iOS/iPadOS 16.4 or newer and an installed web app. On Android, allow notifications for the browser or installed Wasl app. Browser/OS power-saving settings may still delay delivery.

The ringtone menu in Wasl selects one of three locally generated tones for an open page. When the page is closed, the notification uses the operating system's default notification sound; web apps cannot set a custom notification sound or force a heads-up banner/full-screen call UI. Android notification pop-up, sound, and vibration depend on the user's system notification/channel settings; iOS follows Focus and notification settings.

These are Web Push call alerts, not native phone calls: a notification can wake the service worker while Wasl is closed if the device is on and online, but it cannot ring a powered-off phone or guarantee a full-screen native call UI. A recipient taps the notification to open Wasl and accept while the call is still ringing. Native custom call sounds and CallKit/Android ConnectionService behavior require separate native mobile apps.

## Wasl brand assets

The supplied navy/gradient and white logo variants are kept under `public/`: `wasl-logo-transparent.png` is used on light surfaces, `wasl-logo-on-dark.png` is available for dark surfaces, and `icon-192.png`, `icon-512.png`, `apple-touch-icon.png`, and the two favicon sizes are used for app/browser icons. The supplied web, standard, and dark icon exports are also retained there.

## Data model and access controls

- `allowed_emails/{lowercaseEmail}` stores `email`, `role`, `default_display_name`, `is_active`, and `created_at`. Admins manage the list. A member can only read the invitation document addressed to their authenticated email.
- `profiles/{uid}` stores the official display name, email, role, activation state, live status, and last-seen timestamp. Active members can read the directory; only admins manage other profiles.
- `custom_nicknames/{viewerUid}_{targetUid}` stores private viewer-to-member names. Firestore rules restrict every nickname document to its owner.
- `calls/{callId}` stores caller/callee IDs, call type, lifecycle status, SDP offer/answer, and timestamps. ICE candidates are in `caller_candidates` and `callee_candidates` subcollections. Rules restrict call and candidate access to the two participants.
- `call_logs/{callId}_{ownerUid}` stores one private log entry per participant, so each person's history can use their own nicknames.
- `status/{uid}/{connectionId}` stores each browser session's RTDB presence. RTDB `onDisconnect()` marks a session offline; the `mirrorPresence` Cloud Function aggregates sessions and mirrors online/last-seen values into the profile.
- `push_tokens/{uid}/devices/{deviceId}` stores the signed-in user's FCM browser token; Firestore rules let only that user manage their registered devices.

The `firestore.rules`, `database.rules.json`, and `firestore.indexes.json` files are deployed by the Firebase CLI configuration in `firebase.json`. Do not loosen these rules or expose an Admin SDK service-account key in the browser.

## Two-browser call test

1. Add two different lowercased email documents to `allowed_emails`; use one for the admin and one for a member.
2. Run `npm run dev`, then sign up and sign in as the admin in one browser profile.
3. Open the same development URL in a second browser profile (or another device) and sign up/sign in as the invited member.
4. Confirm both appear in the directory and their online badges update. In the first browser, save a nickname for the second member and confirm only the first browser displays it.
5. Start a voice or video call from either browser. Accept it in the other, verify two-way audio/video, mute, camera toggle, timer, and hang-up. Confirm the call appears in each participant's recents with their own saved name.
6. Repeat and decline a call, then test missed-call behavior by leaving the incoming alert unanswered for 45 seconds. Test across different networks when possible; configure TURN if STUN-only connectivity fails.

## Commands

- `npm run dev` — local development
- `npm run build` — TypeScript check and production build
- `npm run preview` — preview the production build
