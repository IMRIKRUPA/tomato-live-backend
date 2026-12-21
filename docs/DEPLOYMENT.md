# Deployment Guide — Tomato Live Backend

This guide covers preparing and deploying Tomato Live across **Neon PostgreSQL**, **Upstash Redis**, **Vercel (API)**, and **Render (Background Worker)**. Never commit or paste real secrets into documentation or source files.

---

## 1. Architecture Options

### Option A (Recommended Free Plan): Combined Render Free Web Service
Render does **not** offer a free Background Worker tier. [render.yaml](../render.yaml) therefore runs **both** the Express API and the BullMQ dispatch/timeout/offline workers inside a single **Render Free Web Service** via `npm start` (`node scripts/start-combined.js`).

- Listens on `0.0.0.0:$PORT` (uses Render's injected `PORT`).
- Uses a single-flight guard in `startWorker()` to prevent duplicate BullMQ worker startup.
- Shares one Prisma Client singleton across API and worker.
- Shuts down gracefully on `SIGTERM`/`SIGINT` in order: HTTP + SSE → BullMQ workers → shared Redis & Prisma.
- **Render Free limitations to know honestly:**
  - Free Web Services **spin down after inactivity** (~15 min with no inbound HTTP traffic). While sleeping, the in-process BullMQ worker is paused until the next HTTP request wakes the service. Keep it awake during evaluation windows or upgrade to a paid always-on instance.
  - Free tier provides **512 MB RAM**; running plain compiled Node.js (without `tsx`) and sharing one Prisma singleton keeps footprint low.

### Option B (Optional Split): Vercel API + Dedicated Worker Host
- **Vercel** hosts serverless HTTP functions with finite execution timeouts (`maxDuration: 60` in `vercel.json`). It **cannot** run a persistent BullMQ worker.
- A separate persistent Node.js worker host runs `npm run start:worker` (`node apps/worker/dist/worker.js`).

### Managed Infrastructure (Both Options)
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

## 6. Deploying Combined API + Worker on Render Free Web Service

1. In Render, choose **New → Blueprint** and point to this repository (reads [render.yaml](../render.yaml)).
2. Confirm the service configuration:
   - Service type: **Web Service** (`tomato-live-backend`)
   - Plan: **Free**
   - Build Command: `npm ci --include=dev && npm run prisma:generate && npm run build`
   - Start Command: `npm start` *(runs `node scripts/start-combined.js`)*
   - Health Check Path: `/health`
3. Fill in all secret environment variables marked `sync: false`:
   - `DATABASE_URL` (Neon pooled PostgreSQL URL)
   - `REDIS_URL` (Upstash TCP `rediss://` URL)
   - `JWT_SECRET` (random secret >= 32 bytes)
   - `WEBHOOK_SECRET` (e.g. `whsec_aiopen_r2_test` during R2 evaluation)
   - `GEMINI_API_KEY` *(optional — omit to use DB-grounded fallback)*
   - `CORS_ORIGIN` *(optional — comma-separated origins)*
   - Set `ENABLE_EVAL_ENDPOINTS=true` only during automated evaluation; keep `false` otherwise.
4. Deploy and check Render logs for:
   - `Tomato Live API server started`
   - `Starting Tomato Live background worker`
   - `Rider offline detection job started`
   - `Dispatch and offer-timeout BullMQ workers started`
   - `Combined Tomato Live API + BullMQ worker service is ready`

On redeploys or shutdowns, Render sends `SIGTERM`; `scripts/start-combined.js` drains HTTP/SSE, closes BullMQ workers, and disconnects Redis and Prisma cleanly within a 25s safety timeout.

*(If you later upgrade to a dedicated worker host, `npm run start:api` and `npm run start:worker` remain available to run the API and worker independently.)*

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
