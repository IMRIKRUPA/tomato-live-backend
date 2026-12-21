# Deployment Guide — Tomato Live Backend

This guide covers preparing and deploying Tomato Live across **Neon PostgreSQL**, **Upstash Redis**, **Vercel (API)**, and **Render (Background Worker)**. Never commit or paste real secrets into documentation or source files.

---

## 1. Architecture Note: Why API & Worker Are Separate

- **Vercel** hosts serverless HTTP functions with finite execution timeouts (`maxDuration: 60` in `vercel.json`). It **cannot** run a persistent BullMQ worker.
- **Render** hosts the persistent `tomato-live-worker` background process (`node apps/worker/dist/worker.js`) which holds live Redis connections for `order-dispatch`, `offer-timeout`, and `rider-offline-check`.
- **Neon** hosts PostgreSQL.
- **Upstash** hosts Redis over a BullMQ-compatible TCP TLS connection (`rediss://`).

---

## 2. Neon PostgreSQL Setup

1. Create a new project in [Neon Console](https://console.neon.tech) and select a region close to your Vercel/Render services (e.g., Singapore / `ap-southeast-1`).
2. Copy **both** connection strings from the dashboard:
   - **Pooled URL** (hostname contains `-pooler`): used at **runtime** (`DATABASE_URL`) by Vercel serverless functions and the Render worker. Append `?sslmode=require` (and `?pgbouncer=true&connection_limit=1` on serverless if needed).
   - **Direct URL** (no `-pooler`): recommended when running **Prisma migrations** (`npx prisma migrate deploy`).
3. Note on `prisma/schema.prisma`: the schema currently configures `url = env("DATABASE_URL")`. Pass your direct connection URL inline when running migrations:
   ```bash
   DATABASE_URL="<NEON_DIRECT_URL>" npm run prisma:migrate:deploy
   ```
   *(Optional enhancement: add `directUrl = env("DIRECT_URL")` to `datasource db` in `prisma/schema.prisma` if you want Prisma CLI to read a separate variable automatically.)*

---

## 3. Upstash Redis Setup

1. Create a database in [Upstash Console](https://console.upstash.com) in the same region as your worker.
2. Copy the **TCP Redis URL** (starts with `rediss://default:<password>@<host>:6379`).
   - **Do NOT use the Upstash REST API URL (`https://...`)** — `ioredis` and BullMQ require the TCP Redis protocol.
   - `packages/shared/src/redis.ts` automatically enables TLS when the URL begins with `rediss://`.
3. Watch Upstash request limits: BullMQ polling generates steady background commands; review your plan quota and consider tuning polling intervals if you stay on a strict free tier during long idle periods.

---

## 4. Environment Variables

Configure these in **both** Vercel (API) and Render (Worker) dashboards as noted:

| Variable | Vercel API | Render Worker | Notes |
|----------|------------|---------------|-------|
| `NODE_ENV` | `production` | `production` | Disables dev logs |
| `DATABASE_URL` | Required | Required | Neon pooled PostgreSQL URL |
| `REDIS_URL` | Required | Required | Upstash TCP `rediss://` URL |
| `JWT_SECRET` | Required | — | Random secret, >= 32 bytes (`openssl rand -hex 32`) |
| `JWT_EXPIRES_IN` | `1d` | — | Token lifetime |
| `WEBHOOK_SECRET` | Required | — | Assessment secret (`whsec_aiopen_r2_test` for R2 evaluation) |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | — | Max webhook timestamp skew |
| `GEMINI_API_KEY` | Optional | — | Leave unset to use DB-grounded fallback |
| `GEMINI_MODEL` | `gemini-2.5-flash` | — | Configurable Gemini model |
| `ENABLE_EVAL_ENDPOINTS` | `false` (set `true` only during automated evaluation) | — | Defaults to `false` in code |
| `DISPATCH_RADIUS_KM` | Optional | Required (`5`) | Max Haversine search radius |
| `OFFER_TIMEOUT_SECONDS` | Optional | Required (`30`) | Offer expiration window |
| `RIDER_OFFLINE_SECONDS` | Optional | Required (`60`) | Silence timeout before marking offline |
| `AVERAGE_RIDER_SPEED_KMH` | Required (`20`) | Optional | Straight-line ETA speed |
| `SSE_HEARTBEAT_SECONDS` | Required (`15`) | — | SSE heartbeat interval |
| `CORS_ORIGIN` | Recommended | — | Comma-separated allowed origins |

---

## 5. Deploying the API to Vercel

1. Push the repository to GitHub (when ready).
2. Import the repository into Vercel using the root folder as project root.
3. Vercel automatically reads [vercel.json](../vercel.json):
   - `installCommand`: `npm ci`
   - `buildCommand`: `npm run prisma:generate && npm run build`
   - Routes all paths (`/(.*)`) to [api/index.ts](../api/index.ts).
   - Bundles `node_modules/swagger-ui-dist/**` so `/docs` loads cleanly.
4. Set all required API environment variables in Vercel Project Settings.
5. Deploy and verify `GET https://<your-api>/health` and `GET https://<your-api>/docs/openapi.json`.

### Important Serverless SSE Limitation

Vercel serverless functions enforce a maximum execution duration (`maxDuration: 60` seconds on compatible plans; shorter on Hobby tier). As a result:
- SSE connections to `GET /api/orders/:id/track` **are not guaranteed to stay open indefinitely** on Vercel.
- Clients must listen for stream closure and reconnect automatically with the `Last-Event-ID` header (the server replies with a fresh authoritative snapshot).
- If uninterrupted multi-minute SSE streams are required, deploy `apps/api` to a persistent Node.js host (such as Render Web Service, Railway, or Fly.io) instead of Vercel.

---

## 6. Deploying the Worker to Render

1. In Render, choose **New → Blueprint** and point to this repository (reads [render.yaml](../render.yaml)).
2. Confirm the service type is **Background Worker** (`tomato-live-worker`).
3. Fill in the secret environment variables marked `sync: false` (`DATABASE_URL`, `REDIS_URL`).
4. Deploy and check Render logs for:
   - `Starting Tomato Live background worker`
   - `Rider offline detection job started`
   - `Dispatch and offer-timeout BullMQ workers started`

Render automatically restarts the worker process if it exits unexpectedly; graceful `SIGINT`/`SIGTERM` handlers close BullMQ workers, Redis connections, and Prisma cleanly during redeploys.

---

## 7. Post-Deployment Verification Checklist

1. **API health:** `curl https://<api>/health` → `200 OK`
2. **OpenAPI docs:** Open `https://<api>/docs` and `curl https://<api>/docs/openapi.json`
3. **Worker logs:** Confirm no Redis auth/TLS errors or Prisma connection errors in Render.
4. **End-to-end smoke test (if `ENABLE_EVAL_ENDPOINTS=true` temporarily):**
   - Create actors via `POST /api/eval/actors`
   - Create order via `POST /api/orders`
   - Send signed `POST /api/payments/webhook`
   - Transition `ACCEPTED` → `READY`
   - Confirm worker logs `Created dispatch offer for nearest eligible rider`
   - Verify `GET /api/riders/:id/offers` and `POST /api/riders/:id/offers/:offerId/accept`
   - Stream `GET /api/orders/:id/track` with `curl -N`
5. **Turn off eval endpoint** (`ENABLE_EVAL_ENDPOINTS=false`) when automated evaluation ends.
6. **Keep services active:** Disable auto-sleep/pause settings on Render/Neon/Upstash during the required evaluation window.
