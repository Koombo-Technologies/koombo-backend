# Koombo Backend

Existing Express and MongoDB backend for Koombo seller listings and Telegram operations.

For Render, set the service root to this `backend` directory, use `npm ci` as the build command and `npm start` as the start command. Production serves `https://koombo-back.onrender.com`; local API development serves `http://localhost:5000`. See the repository-level README for required Render environment settings. The production `JWT_SECRET` must be configured out of band and must be at least 32 non-placeholder characters; the server intentionally refuses to start if it is missing or weak.

## Seller push notifications (Firebase Cloud Messaging)

The seller PWA stores authenticated FCM tokens in MongoDB and sends them through Firebase Admin. In Firebase Console, enable Cloud Messaging and create a service-account key for project `koombo-3ae09`. Keep the downloaded private key out of source control and set the complete service-account JSON as the backend-only `FIREBASE_SERVICE_ACCOUNT_JSON` secret; set `FIREBASE_PROJECT_ID=koombo-3ae09` as well. The seller app needs the Web Push certificate key from Firebase Console in `NEXT_PUBLIC_FIREBASE_VAPID_KEY` (the local seller environment already has this setting). Restart both apps after changing environment settings. The existing VAPID/Web Push path remains the fallback when Admin credentials are unavailable.

Run the seller app on `localhost` for browser permission/token checks, sign in as a seller, and enable notifications under App & notifications. FCM tokens are associated with the seller's authenticated ID and removed when they become invalid. Buyer-message notifications use the existing conversation/message flow. This backend currently has no verified buyer-order or payment event source, so it deliberately does not report listing status changes or connector withdrawals as buyer orders/payments.

## Seller signup email (Resend)

Google seller signup uses the email from the verified Google identity token and enqueues one idempotent welcome email to that address. Set backend-only `RESEND_API_KEY` and `RESEND_FROM_EMAIL` to a sender address on a domain verified in Resend; `RESEND_FROM_NAME` is optional. Seller welcome mail uses `RESEND_SELLER_WELCOME_TEMPLATE_ID` if configured, otherwise the backend sends its built-in HTML welcome message. Resend cannot deliver until its API key is valid and the sender domain/address is verified. No Resend secret belongs in the seller frontend environment.

## Commission ledger and mobile money withdrawals

The codebase did not previously contain a proper immutable commission ledger. The connector earnings path used a single `earningsBalance` value on the connector profile, which was not auditable or transaction-safe. That model has now been supplemented with a ledger-backed payout flow that records each financial movement as a discrete transaction and keeps balance calculations tied to verified ledger entries.

### Required environment settings

Add the following to your backend environment before running the Paystack withdrawal flow:

- `KOOMBO_MINIMUM_WITHDRAWAL_GHS=100`
- `PAYSTACK_SECRET_KEY=sk_test_xxx` (server-side only; never expose this to the frontend)
- `PAYSTACK_PUBLIC_KEY=pk_test_xxx`
- `PAYSTACK_TEST_MODE=true`
- `ADMIN_SECRET=your-admin-secret`

Use a Paystack test account while validating the complete Ghana mobile money payout flow. In test mode, create a Paystack test recipient and confirm the transfer flow using your test credentials.

## Koombo Seller AI

Telegram is the seller operating interface; buyers continue to shop and message sellers through the Koombo app. A deterministic intent router handles common product and inventory requests before optional OpenRouter structured-intent parsing. AI calls are budgeted and circuit-protected; product changes still use seller-scoped business services and confirmations. Listings remain pending Koombo review and buyer replies use the existing conversation system. This backend has no seller dashboard, order/payment source, or verified revenue data. See [docs/telegram-seller-ai.md](docs/telegram-seller-ai.md) for setup and current limits.
# koombo-back
