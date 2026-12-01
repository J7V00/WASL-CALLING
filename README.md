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
4. For Android, register an Android app in the same Firebase project with package name `com.wasl.privatecalling`, download `google-services.json`, and put it at `android/app/google-services.json`. For iOS, register the matching bundle ID in Firebase and add its `GoogleService-Info.plist` to the generated Xcode project.
5. Install the Firebase CLI, sign in, and select the project:

   ```sh
   npm install
   npx firebase-tools login
   ```

   This checkout is already associated with the Firebase project `wasl-calling`.

6. Deploy the Firebase rules, indexes, and web/Android call functions:

   ```sh
   npx firebase-tools deploy --only firestore:rules,firestore:indexes,database,functions:mirrorPresence,functions:notifyIncomingCall,functions:clearIncomingCallNotification,functions:expireRingingCalls
   ```

   Cloud Functions and the scheduled missed-call cleanup require the **Blaze** plan. The Realtime Database instance and Cloud Functions must use compatible regions. If the RTDB is not in `us-central1`, change the `region` in `functions/index.js` to match before deploying. For web/PWA notifications, also set `VITE_FIREBASE_VAPID_KEY` in `.env` and Render using the public key from Firebase **Project settings → Cloud Messaging → Web Push certificates**.
7. For native iOS incoming calls only, create an APNs authentication key in the Apple Developer portal, enable **Push Notifications** and **Background Modes → Voice over IP**, then securely set the secrets:

   ```sh
   npx firebase-tools functions:secrets:set APNS_KEY_ID
   npx firebase-tools functions:secrets:set APNS_TEAM_ID
   npx firebase-tools functions:secrets:set APNS_PRIVATE_KEY
   npx firebase-tools deploy --only functions:notifyIncomingIosCall,functions:clearIncomingIosCallNotification
   ```

   `APNS_PRIVATE_KEY` is the contents of the Apple `.p8` key. The default APNs environment is `sandbox`; set `APNS_ENVIRONMENT=production` in `functions/.env.<project-id>` for a production-signed iOS app. The default bundle ID is `com.wasl.privatecalling`.
8. In **Firestore Data**, bootstrap the first admin by creating a document in `allowed_emails`. Use the lowercase email as the document ID, with fields:

   Add these fields: `email` (string, same lowercase address), `role` (`admin`), `default_display_name` (string), and `is_active` (boolean). `created_at` may be added as a Firestore timestamp.

   Create additional invites through the Admin screen once the owner has registered and signed in. Users must create an account with an email already in this active allowlist. If an account is created for an unauthorized email, Wasl immediately attempts to delete it and signs out.
9. Start the web app:

   ```sh
   npm run dev
   ```

   For production, serve the app over HTTPS; browsers require a secure context for camera and microphone access.
10. For Render hosting, push the project to GitHub and create a **Static Site** in Render from that repository. The included [`render.yaml`](./render.yaml) builds with `npm install && npm run build`, publishes `dist`, and rewrites app routes. Add the listed `VITE_FIREBASE_*` variables and VAPID key in Render's environment settings. After Render provides the site URL, add its domain (without `https://`) under **Authentication → Settings → Authorized domains** in Firebase Console. Firebase Functions still need to be deployed separately using the Firebase CLI command above.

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

Each user must sign in on each device and press the bell button in Wasl to register that device for incoming calls. On native apps, allow the requested permissions; on Android, also allow full-screen notifications when Wasl opens the Android setting. Tokens are stored under `push_tokens/{uid}/devices/{deviceId}`. The `notifyIncomingCall` Cloud Function uses Android high-priority FCM and iOS APNs VoIP pushes to show the native incoming-call screen. The caller appears with the callee's private nickname when available. `clearIncomingCallNotification` ends the native alert, and `expireRingingCalls` marks unanswered calls as missed after about 45 seconds. Calls can be started even when the member's presence says offline; the device still needs power, network access, and a registered push token to receive an alert.

### Native Android and iOS apps

The Android Capacitor project is included. Install Android Studio and its SDK, add `google-services.json` as described above, then run:

```sh
npm run android
```

Android requires API 26 or newer. The first run of the bell button asks for microphone and notification access and, when needed, opens Android's **Full-screen notifications** setting. Android 14+ or Google Play may restrict full-screen intent access; without it, users receive a notification instead of the full-screen screen. The native incoming screen uses the phone's ringtone/vibration settings. The in-app ringtone selector changes the web-page ringtone only.

There is not yet a generated iOS project in this checkout. On a Mac with full Xcode and the required iOS tooling installed, generate it once with `npx cap add ios`, then place `GoogleService-Info.plist` in the Xcode app target, set the bundle ID to `com.wasl.privatecalling`, and enable **Push Notifications** and **Background Modes → Voice over IP** (and **Audio** for an active background call). Add `NSCameraUsageDescription` and `NSMicrophoneUsageDescription` in the app target's Info settings with Arabic explanations that Wasl uses the camera and microphone for calls. Build and run on a real iPhone with:

```sh
npm run ios
```

Native calls are not ordinary carrier calls and cannot ring a powered-off or offline phone. Force-stopping the app, disabling notifications, Focus/Do Not Disturb, battery restrictions, missing APNs credentials, or missing full-screen permission can prevent or reduce alerts. On iOS, a user force-quit may prevent background VoIP delivery until Wasl is opened again. The browser/PWA version cannot display a native call UI over other apps; its notification must be tapped to return to Wasl.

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
7. For native background testing, install Wasl on two real devices, sign in on both, press the bell on each device, grant permissions, and verify Android's full-screen access. Lock the receiving phone and call it from the other device. Answer, verify two-way audio/video, mute, camera toggle, and hang up. Also test Android while Wasl is removed from Recents and iOS while Wasl is backgrounded; force-stop/force-quit behavior is limited by the operating system.

## Commands

- `npm run dev` — local development
- `npm run build` — TypeScript check and production build
- `npm run preview` — preview the production build
