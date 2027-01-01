# Koombo Seller PWA and Web Push deployment

## Seller notification centre and delivery

Seller notifications are implemented with the existing Express, MongoDB, Socket.IO, service-worker, and Web Push infrastructure; Firebase is not used for Seller notification delivery. Each notification is stored in the `sellernotifications` MongoDB collection and associated with the seller ID from the authenticated seller JWT. The Seller dashboard loads this history from the authenticated API, receives new entries over a seller-only Socket.IO room, and keeps an encrypted local copy in the existing IndexedDB offline store. Read-state changes made offline are queued and synchronized on reconnect.

The first authenticated dashboard visit creates one personalized welcome notification for that seller. A unique `{ sellerId, dedupeKey }` index makes initialization safe across repeated logins and concurrent requests. Existing sellers receive the same welcome on their next dashboard visit. Subsequent seller push-triggered events are persisted through the existing notification delivery service before realtime and Web Push delivery.

The permission request is never automatic. The Home screen shows a dismissible in-app explanation; the browser permission dialog appears only after the seller taps **Enable notifications**. Profile → **App & notifications** remains available for device and category settings.

## VAPID key setup

Generate one VAPID pair for the production application from the backend directory with `npx web-push generate-vapid-keys`. The command prints both values; keep the private key in a password manager or secret manager and do not commit it, paste it into frontend settings, or include it in support logs. Reuse this same pair for each environment that needs to keep its existing subscriptions valid; changing the pair invalidates prior browser subscriptions.

Configure the same pair in the two deployment environments:

- Seller frontend (Vercel): `NEXT_PUBLIC_VAPID_PUBLIC_KEY` = public key only.
- Backend (Render): `VAPID_PUBLIC_KEY` = the same public key, `VAPID_PRIVATE_KEY` = private key, and `VAPID_SUBJECT` = a valid contact URI such as `mailto:support@koomboapp.com`.

Set the public key in the local seller app's ignored `.env.local` when testing. The backend `.env.example` and seller `.env.local.example` contain placeholders only. Also set the seller app's `NEXT_PUBLIC_API_BASE` to the Express API origin, and set backend `SELLER_APP_URL` (or `CORS_EXTRA_ORIGINS`) to the exact Seller app origin. Keep the existing `MONGODB_URI` and production `JWT_SECRET` configured. Redeploy both services after setting production variables. Push requires HTTPS (localhost is accepted for local development), a supported browser, and a seller-initiated permission grant.

Android Chrome supports push for the installed PWA. iPhone/iPad support requires iOS/iPadOS 16.4 or later and the Seller app added to the Home Screen and launched as an installed web app; ordinary Safari tabs do not receive Web Push. The service worker uses the standard Push API and displays lock-screen notifications when the OS/browser permits it. Notification delivery while an app is fully closed is controlled by the platform's installed-PWA push support and system notification settings.

## What is wired

- The seller-authenticated API stores subscriptions against the seller identity from the seller JWT. Multiple endpoints/devices are supported; a seller can only delete their own device endpoint.
- Seller notification preferences are stored on the existing Seller document and applied when delivering each category.
- Buyer enquiry/message writes and listing approval/rejection/sold transitions in the active backend send Web Push. Repeated lifecycle state submissions do not send repeated approval/rejection/sold pushes; stable notification tags collapse repeat deliveries.
- Admin-only endpoints are mounted under `/api/admin/notifications`: `POST /announcement` sends to non-rejected sellers, while `POST /seller/:sellerId/account-update` targets one seller. Both honor preferences and do not call or replace Resend email delivery.
- Invalid subscriptions (HTTP 404/410) are deleted automatically. Other delivery failures are logged without failing the business request.
- The service worker caches only the offline shell and static assets, never `/api` responses or private seller data.
- Existing Web Push subscriptions are restored by the browser's service-worker registration and matched to the seller again through the authenticated subscription API. Multiple devices are stored independently.

## Current order limitation

This backend has no order model or order-creation lifecycle (its existing seller command explicitly reports order management unavailable). The `orders` preference is present, but no order push is emitted until a real order/payment event is added. A listing being marked sold is not treated as an order or payment confirmation.

## Smoke test checklist

1. Set matching VAPID keys, deploy, and open the seller dashboard on HTTPS.
2. In Profile → App & notifications, enable notifications. Confirm the browser asks for permission only after that click and the settings show this device as enabled.
3. Sign into a second browser/device for the same seller and enable notifications; verify both endpoints are retained. Disable one and verify the other remains registered.
4. Disable a category, create the corresponding backend event, and confirm no push is sent; re-enable it and confirm delivery.
5. Create a buyer message/enquiry and verify a generic notification opens the seller inbox. Exercise product approval, rejection, and sold transitions through the authenticated admin routes.
6. Use iOS Safari's Share → Add to Home Screen; use the browser's install prompt on Android Chrome and compatible desktop browsers. Launch in standalone mode and verify existing setup/onboarding and authentication remain unchanged.
7. Load the app offline and verify the fallback is shown; inspect service-worker caches to ensure no API/authenticated response is cached.

Real-device testing is still required: the workspace build cannot simulate Android/iOS installation surfaces or OS-level push delivery.
