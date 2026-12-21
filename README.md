# Tomato Live Backend

Order Dispatch and Live Tracking Backend built with Node.js, TypeScript, Express, PostgreSQL (Prisma), Redis (GEO + Pub/Sub + BullMQ), Server-Sent Events (SSE), and Google Gemini function calling.

## Features

- **Authentication & RBAC (M1):** HS256 JWT auth, `bcrypt` password hashing, four roles (`CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`), ownership verification middleware, Zod validation, and consistent `{ success: false, error: { code, message } }` errors.
- **Order Management & Idempotency (M2):** Trusted server-side pricing from PostgreSQL `menu_items`, `Prisma.Decimal` totals, race-safe `Idempotency-Key` persistence, payment precondition before acceptance, cancellation rules, and enforced state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`).
- **Rider Location & Availability (M3):** `POST /api/riders/:id/location` writes history to PostgreSQL, monotonically updates `lastLocationAt`, indexes fresh coordinates in Redis GEO, and publishes tracking events. A BullMQ repeatable job marks riders offline after 60 seconds without pings.
- **Asynchronous Dispatch Engine (M4):** Separate persistent BullMQ worker (`apps/worker`) consumes `order-dispatch` and `offer-timeout` queues, selects the nearest eligible rider via Redis GEO + Haversine (default 5 km radius), atomically reserves capacity, issues 30-second offers, expires/releases reservations exactly once, and includes an overdue-offer recovery sweep.
- **Real-Time Tracking & ETA (M5):** Authenticated SSE stream at `GET /api/orders/:id/track` backed by multiplexed Redis Pub/Sub, monotonic event IDs, `Last-Event-ID` authoritative snapshot reconnection, periodic heartbeats, and straight-line Haversine ETA.
- **Payment Webhook (M6):** `POST /api/payments/webhook` verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256>` against the **exact raw request body** with timing-safe comparison, configurable timestamp tolerance, replay protection (`UNIQUE(provider_event_id)`), exact amount check, and atomic DB update.
- **AI Support (M7):** `POST /api/support/ask` uses the official `@google/genai` SDK with genuine function/tool calling over 4 allowlisted JWT-authorized tools (`getOrderStatus`, `getRiderLocation`, `calculateOrderDelay`, `classifyDelayReason`) plus a database-grounded fallback when `GEMINI_API_KEY` is missing or Gemini is unavailable.
- **Evaluation Hooks & Load Testing:** Guarded `POST /api/eval/actors` endpoint (`ENABLE_EVAL_ENDPOINTS=true`), isolated 100-rider / 300-order concurrency stress test, and configurable load simulator.
- **API Documentation:** Interactive OpenAPI 3.1 Swagger UI at `/docs` and raw schema at `/docs/openapi.json`.

## Architecture Summary

The API (`apps/api`) and background worker (`apps/worker`) run as independent processes sharing types, constants, Prisma, Redis, and geo utilities via `@tomato-live/shared`. PostgreSQL is the source of truth for all transactional invariants (assignments, rider capacity, idempotency, payment replay); Redis handles fast GEO lookup, BullMQ queues, and ephemeral tracking Pub/Sub. See [ARCHITECTURE.md](ARCHITECTURE.md) for full details and diagrams.

## Technology Stack

- **Runtime & Language:** Node.js (`>=20`, tested on `v24.8.0`), TypeScript (`5.7`)
- **HTTP API:** Express 4, Helmet, CORS, `express-rate-limit`, Zod, Swagger UI (`swagger-ui-express`)
- **Database:** PostgreSQL 16, Prisma ORM 6
- **Queue, GEO & Pub/Sub:** Redis 7, `ioredis`, BullMQ 5
- **Auth & Security:** `jsonwebtoken`, `bcrypt`, Node `crypto` HMAC-SHA256
- **AI:** `@google/genai` (Google Gemini function calling)
- **Logging & Testing:** Pino (with secret redaction), Vitest, Supertest

## Prerequisites

- Node.js `>=20.0.0` and npm `>=10.0.0`
- Docker Desktop (for local PostgreSQL 16 and Redis 7)

## Local Setup

```bash
# 1. Install workspace dependencies
npm install

# 2. Copy environment template and fill in local values
cp .env.example .env

# 3. Start PostgreSQL and Redis locally
npm run infra:up

# 4. Generate Prisma client and apply migrations
npm run prisma:generate
npm run prisma:migrate

# 5. Build and typecheck all workspaces
npm run typecheck
npm run build
```

> Local Docker defaults match:
> `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public`
> `REDIS_URL=redis://localhost:6379`
> Generate a strong local `JWT_SECRET` (at least 16 chars) using `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

## Environment Variables

| Variable | Default / Example | Purpose |
|----------|-------------------|---------|
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `PORT` | `3000` | API HTTP port |
| `DATABASE_URL` | *(required)* | PostgreSQL connection string |
| `REDIS_URL` | *(required)* | TCP Redis URL (`redis://` or `rediss://`) for BullMQ, GEO, Pub/Sub |
| `JWT_SECRET` | *(required, >=16 chars)* | HS256 signing secret |
| `JWT_EXPIRES_IN` | `1d` | JWT expiry duration |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 payment webhook signing secret |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Max allowed webhook timestamp skew |
| `GEMINI_API_KEY` | *(optional)* | Google Gemini API key (triggers DB-grounded fallback if blank) |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model name |
| `ENABLE_EVAL_ENDPOINTS` | `false` (`true` in `.env.example`) | Guards `POST /api/eval/actors` (`404` when disabled) |
| `DISPATCH_RADIUS_KM` | `5` | Max Haversine rider matching radius |
| `OFFER_TIMEOUT_SECONDS` | `30` | Time window before unaccepted offers expire |
| `RIDER_OFFLINE_SECONDS` | `60` | Silence duration before rider is marked offline |
| `AVERAGE_RIDER_SPEED_KMH` | `20` | Speed used for straight-line ETA estimation |
| `SSE_HEARTBEAT_SECONDS` | `15` | Interval for SSE `: heartbeat` comments |
| `CORS_ORIGIN` | *(empty = permissive)* | Comma-separated allowed origins in production |

## Running Locally

Start the API and background worker in separate terminals:

```bash
# Terminal 1 — API server
npm run dev:api

# Terminal 2 — Background worker (BullMQ dispatch, offer timeout, offline sweep)
npm run dev:worker
```

Production-style built start commands:

```bash
npm run build
npm start            # Combined API + BullMQ worker (Render Free Web Service mode)
npm run start:api    # Standalone API server only
npm run start:worker # Standalone BullMQ background worker only
```

Infrastructure & database helpers (all verified against `package.json`):

```bash
npm run infra:up              # Start Docker PostgreSQL & Redis
npm run infra:down            # Stop Docker containers
npm run infra:logs            # Follow container logs
npm run prisma:generate       # Generate Prisma Client
npm run prisma:migrate        # Run dev migrations
npm run prisma:migrate:deploy # Apply committed migrations (production)
npm run prisma:studio         # Open Prisma Studio GUI
```

## API Documentation (Swagger / OpenAPI 3.1)

- Interactive Swagger UI: `http://localhost:3000/docs`
- Raw OpenAPI 3.1 JSON: `http://localhost:3000/docs/openapi.json`

## Testing, Stress Test & Load Simulator

```bash
# Typecheck and compile all packages
npm run typecheck
npm run build

# Run Phases 1–10 test suite (excludes stress test)
npm test

# Watch mode
npm run test:watch

# Run isolated 100-rider / 300-order concurrency stress test
npm run test:stress

# Run small local load simulation
npm run simulate -- --riders 20 --restaurants 4 --customers 10 --orders 40 --concurrency 6 --capacity 2 --duration 30

# Run larger load simulation
npm run simulate -- --riders 100 --restaurants 10 --customers 20 --orders 200 --concurrency 10 --capacity 2 --duration 120
```

See [docs/EVALUATION.md](docs/EVALUATION.md) for measured metrics, flags, and stress-test invariants.

## Example Workflows

### 1. Register / Login & Auth

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Alice","email":"alice@example.com","password":"StrongPassword123!","role":"CUSTOMER"}'

curl http://localhost:3000/api/auth/me \
  -H "Authorization: Bearer <JWT>"
```

### 2. Evaluation Actors (Seeding)

There is no standalone seed script; with `ENABLE_EVAL_ENDPOINTS=true`, use `POST /api/eval/actors` to seed riders (with Redis GEO coordinates), restaurants (each with a default `250.00` menu item `"Eval Combo Meal"`), and customers:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":10,"restaurants":2,"customers":2,"near":{"lat":16.5062,"lng":80.6480},"rider_capacity":2}'
```

### 3. Order Lifecycle & Payment Webhook

```bash
# Create idempotent order (total computed strictly from DB menu_items)
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer <CUSTOMER_JWT>" \
  -H "Idempotency-Key: order-001" \
  -H "Content-Type: application/json" \
  -d '{"restaurantId":"<RESTAURANT_ID>","deliveryLatitude":16.515,"deliveryLongitude":80.66,"items":[{"menuItemId":"<MENU_ITEM_ID>","quantity":1}]}'

# Sign & send payment webhook over exact raw bytes
BODY='{"id":"evt_001","type":"payment.succeeded","data":{"order_id":"<ORDER_ID>","amount":250}}'
TS=$(date +%s)
SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')
curl -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "$BODY"

# Restaurant transitions: ACCEPTED -> READY (READY enqueues BullMQ dispatch)
curl -X POST http://localhost:3000/api/orders/<ORDER_ID>/status \
  -H "Authorization: Bearer <RESTAURANT_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"status":"ACCEPTED"}'

curl -X POST http://localhost:3000/api/orders/<ORDER_ID>/status \
  -H "Authorization: Bearer <RESTAURANT_JWT>" \
  -H "Content-Type: application/json" \
  -d '{"status":"READY"}'
```

### 4. Real-Time SSE Tracking

```bash
curl -N \
  -H "Authorization: Bearer <JWT>" \
  -H "Accept: text/event-stream" \
  http://localhost:3000/api/orders/<ORDER_ID>/track
```

Details: [docs/SSE_TRACKING.md](docs/SSE_TRACKING.md).

### 5. AI Support (Gemini Tool Calling + Fallback)

```bash
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer <JWT>" \
  -H "Content-Type: application/json" \
  -d '{"question":"Where is my order?"}'
```

Details: [docs/AI_SUPPORT.md](docs/AI_SUPPORT.md).

## Deployment

- **Render Free Web Service (Recommended Free Option):** [render.yaml](render.yaml) runs **both** the Express API (listening on `0.0.0.0:$PORT`) and the BullMQ background workers inside one Node.js process via `npm start` (`node scripts/start-combined.js`).
- **Optional Split Deployment:** Vercel serverless config in [vercel.json](vercel.json) + [api/index.ts](api/index.ts) (for API only; pair with a persistent worker host).
- **Database & Redis:** Neon PostgreSQL + Upstash Redis (TCP `rediss://` URL).
- Full step-by-step guide: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Known Limitations

- **ETA is straight-line (Haversine)**, not road-network routing or live traffic ETA.
- **Redis Pub/Sub is ephemeral:** `Last-Event-ID` reconnects receive a fresh authoritative snapshot rather than replaying missed intermediate events.
- **Serverless SSE timeouts:** Vercel limits per-request execution duration (`maxDuration: 60` in `vercel.json`); clients must reconnect using `Last-Event-ID`, or host the API on a persistent Node.js server for long-lived uninterrupted streams.
- **Gemini live calls:** Automated tests mock the Gemini network adapter; live Gemini API behavior requires setting a valid `GEMINI_API_KEY`.
- **Operational delay thresholds:** Because orders do not store a promised delivery time, `calculateOrderDelay` and `classifyDelayReason` compare real timestamps against operational reference windows (`5` min payment, `20` min prep, `5` min dispatch, `45` min total).
- **Eval endpoint security:** Always set `ENABLE_EVAL_ENDPOINTS=false` in production outside automated assessment windows.
