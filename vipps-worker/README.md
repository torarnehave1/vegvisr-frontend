# vipps-worker

Independent Cloudflare Worker for **Vipps MobilePay ePayment v1** (`https://api.vegvisr.org/vipps/*`), kept separate from `billing-worker` (Stripe) while sharing the `vegvisr_org` D1 database.

## Setup (Merchant Test environment)

By default `wrangler.toml` targets the Vipps MobilePay Merchant Test (MT) environment (`https://apitest.vipps.no`).

1. Set the Merchant Test secrets from the Vipps MobilePay portal:
   ```bash
   wrangler secret put VIPPS_CLIENT_ID
   wrangler secret put VIPPS_CLIENT_SECRET
   wrangler secret put VIPPS_SUBSCRIPTION_KEY
   wrangler secret put VIPPS_MSN
   wrangler secret put VIPPS_WEBHOOK_SECRET
   ```
2. Apply the additive D1 tables (also auto-created on first request):
   ```bash
   wrangler d1 execute vegvisr_org --remote --file=schema.sql
   ```
3. Run tests and deploy:
   ```bash
   npm test
   npm run deploy
   ```

## Endpoints

- `GET /vipps/health` — Environment (`test` / `prod`), API base URL, and secret presence check.
- `POST /vipps/payments` — Create an ePayment (`{ amountMinor, currency, description, returnUrl, worldId, productId, buyerEmail }`).
- `GET /vipps/payments/:reference` — Poll live payment status from Vipps and sync D1.
- `POST /vipps/payments/:reference/capture` — Capture an authorized payment (`{ amountMinor, currency }`).
- `POST /vipps/payments/:reference/cancel` — Cancel an authorized, uncaptured payment.
- `POST /vipps/webhook` — Receive Vipps Webhooks API events with `x-ms-content-sha256` and `HMAC-SHA256` verification.
