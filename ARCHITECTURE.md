# System Architecture — Tomato Live Backend

This document describes the architecture, data invariants, concurrency design, and deployment topology of **Tomato Live Backend**, clearly separating implemented functionality from potential future enhancements.

## 1. System Overview

```mermaid
flowchart LR
  Clients["Clients (Customer / Restaurant / Rider / Admin)"]
  Payment["Payment Provider Webhook"]
  Gemini["Google Gemini API"]

  subgraph API["apps/api (Express + TypeScript)"]
    Auth["JWT Auth + RBAC + Zod"]
    Orders["Order Service + Idempotency"]
    Payments["Raw-body HMAC Webhook"]
    Locations["Rider Location Ingestion"]
    Offers["Rider Offers & Accept API"]
    SSE["SSE Tracking Stream"]
    Support["AI Support (Tool Calling + Fallback)"]
    Docs["Swagger UI (/docs)"]
  end

  subgraph Data["Shared Infrastructure"]
    PG[("PostgreSQL 16 (Prisma)")]
    Redis[("Redis 7 (BullMQ + GEO + Pub/Sub)")]
  end

  subgraph Worker["apps/worker (Persistent BullMQ Worker)"]
    DispatchW["order-dispatch Worker"]
    TimeoutW["offer-timeout Worker + Sweep"]
    OfflineW["rider-offline-check Sweep"]
  end

  Clients --> Auth
  Auth --> Orders & Locations & Offers & SSE & Support
  Payment --> Payments
  Support --> Gemini

  Orders & Payments & Offers & Locations & Support --> PG
  Orders -. "enqueue dispatch" .-> Redis
  Locations --> Redis
  SSE <--> Redis
  Redis <--> DispatchW & TimeoutW & OfflineW
  DispatchW & TimeoutW & OfflineW --> PG
```

## 2. Service Responsibilities

### `packages/shared` (`@tomato-live/shared`)
- Shared enums/constants (`USER_ROLES`, `ORDER_STATUSES`, `QUEUE_NAMES`, `REDIS_KEYS`).
- Standardized `AppError` and `{ success: false, error: { code, message } }` formatter.
- Haversine distance and ETA helpers (`geo.ts`).
- Lazy Prisma singleton (`db.ts`) and `ioredis` client factory with automatic TLS for `rediss://` (`redis.ts`).
- Redis GEO pipeline helpers (`rider-geo.ts`).
- BullMQ payload contracts and deterministic colon-free job ID builders (`queues.ts`).
- Structured Pino logger with automatic secret redaction (`logger.ts`).
- Zod environment variable validation (`env.ts`).

### `apps/api` (`@tomato-live/api`)
Stateless HTTP layer (also deployable via `api/index.ts` on Vercel):
- Auth, RBAC, ownership guards, and rate limiting.
- Order creation with server-side `Prisma.Decimal` pricing and PostgreSQL idempotency.
- Order state machine transitions with conditional updates and post-commit dispatch enqueue.
- Rider GPS ingestion updating PostgreSQL history, `GREATEST(last_location_at)`, and Redis GEO.
- Rider offer listing and deadlock-free atomic acceptance.
- Raw-body HMAC-SHA256 payment webhook processing.
- Multiplexed Redis Pub/Sub → SSE streaming with heartbeats and `Last-Event-ID` snapshot reconnection.
- Gemini function/tool calling AI support with allowlisted tools and DB-grounded fallback.
- Guarded `POST /api/eval/actors` evaluation seeding endpoint.
- OpenAPI 3.1 specification (`/docs/openapi.json`) and Swagger UI (`/docs`).

### `apps/worker` (`@tomato-live/worker`)
Persistent background process (deployed independently on Render):
- **`order-dispatch` worker (concurrency 10):** Matches `READY` orders to nearest eligible riders via Redis GEO + Haversine and reserves capacity atomically in PostgreSQL.
- **`offer-timeout` worker (concurrency 10) + 10s recovery sweep:** Expires unaccepted 30s offers, releases `reserved_load` exactly once, and enqueues next-rider dispatch.
- **`rider-offline-check` repeatable job (15s interval):** Marks riders offline after `RIDER_OFFLINE_SECONDS` (60s) of silence and removes those exact IDs from Redis GEO.

## 3. PostgreSQL Data Model & Invariants

PostgreSQL is the **single source of truth**. Core tables:

- `users` (`email UNIQUE`), `customers`, `restaurants`, `menu_items` (`UNIQUE(restaurant_id, name)`), `riders`
- `orders`, `order_items`
- `rider_locations` (indexed by `(rider_id, recorded_at DESC)`)
- `dispatch_offers` (indexed by `(rider_id, status, expires_at)` and `(status, expires_at)`)
- `assignments` (`order_id UNIQUE`)
- `payment_events` (`provider_event_id UNIQUE`)
- `idempotency_records` (`UNIQUE(customer_id, key)`)

Database-level concurrency guards added in the initial migration:
- `riders_capacity_check`: `CHECK (capacity > 0 AND active_load >= 0 AND reserved_load >= 0 AND (active_load + reserved_load) <= capacity)`
- `dispatch_offers_one_pending_per_order_idx`: Partial unique index `ON dispatch_offers (order_id) WHERE status = 'PENDING'`
- `orders_total_non_negative_check`, `order_items_positive_check`, `menu_items_price_non_negative_check`

## 4. Redis Usage

1. **Redis GEO (`riders:geo`):** Stores `(longitude, latitude)` per online rider for sub-millisecond radius search (`GEOSEARCH ... BYRADIUS ... ASC WITHDIST`), plus `rider:<id>:last_seen` TTL keys.
2. **BullMQ Queues:** `order-dispatch`, `offer-timeout`, and `rider-offline-check` (configured with `noeviction` + AOF locally so queued jobs are never evicted).
3. **Redis Pub/Sub (`tracking:order:<orderId>`):** Ephemeral fan-out channel for SSE streams.
4. **Monotonic SSE IDs (`tracking:order:<orderId>:seq`):** Generated via Redis `INCR`.

## 5. Dispatch Concurrency & Locking Strategy

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API as apps/api
  participant Q as Redis / BullMQ
  participant W as apps/worker
  participant DB as PostgreSQL
  participant R as Rider

  Rest->>API: POST /api/orders/:id/status (READY)
  API->>DB: UPDATE orders SET status='READY' (conditional)
  API->>Q: Enqueue dispatch-<orderId>
  Q->>W: Consume job
  W->>Q: GEOSEARCH riders:geo (5 km)
  W->>DB: TX lock orders -> riders -> create PENDING offer + reserved_load+1
  W->>Q: Schedule offer-timeout-<offerId> (delay 30s)
  alt Accepted within 30s
    R->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: TX lock orders -> riders -> dispatch_offers; active_load+1, reserved_load-1, INSERT assignment
    API->>Q: Publish rider.assignment (post-commit)
  else Timeout / Expiry
    Q->>W: Expire offer
    W->>DB: TX lock orders -> riders -> dispatch_offers; status='EXPIRED', reserved_load-1 (once)
    W->>Q: Enqueue dispatch-<orderId>-after-<offerId>
  end
```

Key correctness rules:
- **Global lock ordering:** Every transaction acquires row locks in the exact order **`orders` → `riders` → `dispatch_offers`** to prevent deadlocks.
- **No Redis-only locks:** Redis only nominates nearby riders; PostgreSQL transactions, row locks, conditional updates, and constraints enforce correctness even under multiple competing workers.
- **Exact-once reservation release:** `reserved_load` decrements only when a conditional `UPDATE ... WHERE status = 'PENDING'` returns `count === 1`.
- **Crash recovery:** A 10-second sweep (`runOverdueOffersSweep`) expires overdue offers left behind by any worker restart.
- **No infinite loops:** Previously offered riders are excluded per order; when none remain, the order moves to `AWAITING_DISPATCH`.

## 6. Payment Webhook Security

- `/api/payments` is mounted **before** `express.json()` and uses `express.raw()` to preserve exact wire bytes.
- Signature `X-Signature: t=<unix>,v1=<hex>` is verified with `crypto.timingSafeEqual()` against `HMAC-SHA256(WEBHOOK_SECRET, "<t>.<rawBody>")` within `WEBHOOK_TOLERANCE_SECONDS`.
- Replayed/concurrent duplicate events collide on `UNIQUE(provider_event_id)` inside a single transaction locking `orders FOR UPDATE`.
- Exact `Prisma.Decimal.equals()` comparison rejects mismatched amounts without mutating orders or recording `payment_events`.

## 7. Real-Time SSE Tracking & ETA

- One multiplexed `ioredis` subscriber connection per API process; reference-counted `channels` map ensures each order subscribes at most once regardless of concurrent clients.
- Subscribes **before** fetching the initial snapshot and buffers concurrent messages so no event is dropped in the subscribe/read window.
- Sends `: heartbeat <iso>` comments every `SSE_HEARTBEAT_SECONDS`.
- On `Last-Event-ID` reconnect, returns a fresh authoritative snapshot (`snapshot: true`, `reconnected_from_event_id`) because Redis Pub/Sub does not retain history.
- ETA uses Haversine straight-line distance divided by `AVERAGE_RIDER_SPEED_KMH` (`pickup` target before `PICKED_UP`, `delivery` target at `PICKED_UP`, `null` when missing/stale/terminal).

## 8. Gemini AI Support Tool-Calling Flow

1. `POST /api/support/ask` authorizes the caller's target order strictly via JWT **before** contacting Gemini.
2. `@google/genai` receives 4 explicit `FunctionDeclaration` schemas (`getOrderStatus`, `getRiderLocation`, `calculateOrderDelay`, `classifyDelayReason`).
3. Gemini requests tool call(s); backend validates against a strict allowlist + Zod schema, blocks switching to unauthorized orders, executes real DB/Redis queries, and sends `functionResponse` back to Gemini (bounded to 4 turns / 6 calls).
4. If `GEMINI_API_KEY` is missing or Gemini errors out, the backend executes the same authorized tools and returns a factual DB-grounded response (`mode: "fallback"`).

## 9. Security Boundaries & Error Handling

- Helmet security headers globally (CSP relaxed strictly on `/docs` for Swagger UI assets).
- Configurable CORS via `CORS_ORIGIN`.
- Rate limiting on `/api/auth/*` and `/api/support/ask`.
- 1 MB request body limit.
- Pino logger redacts `password`, `passwordHash`, `token`, `authorization`, `x-signature`, `secret`, `apiKey`.
- `ENABLE_EVAL_ENDPOINTS` defaults to `false` in `packages/shared/src/env.ts`.
- Public self-registration blocks `ADMIN`.

## 10. Deployment Architecture

### Primary Free Deployment — Single Render Free Web Service (`render.yaml`)
Because Render does not provide a free Background Worker tier, `npm start` executes `scripts/start-combined.js`, which runs **both** the Express API (`0.0.0.0:$PORT`) and the BullMQ background workers inside one Node.js process:
- API starts first so Render detects the bound `PORT` and passes `/health`.
- `startWorker()` uses a single-flight module guard to prevent duplicate worker startup.
- Both share the single Prisma Client singleton from `@tomato-live/shared` to reduce memory footprint.
- `SIGTERM`/`SIGINT` shuts down cleanly in order: HTTP/SSE → BullMQ workers → shared Redis & Prisma.

### Optional Split Deployment (`vercel.json` + Standalone Worker)
- **Vercel (`vercel.json` + `api/index.ts`):** Hosts the stateless Express REST API only (cannot host persistent BullMQ workers and imposes `maxDuration: 60` on SSE streams).
- **Standalone Worker (`npm run start:worker`):** Runs `apps/worker/dist/worker.js` independently on any paid worker host.

### Managed Data Stores
- **Neon PostgreSQL:** Managed serverless PostgreSQL (supports pooled runtime URL + direct migration URL).
- **Upstash Redis:** Managed TLS TCP Redis (`rediss://`) compatible with `ioredis` and BullMQ.

## 11. Implemented vs. Future Improvements

### Implemented
- Full monorepo (`shared`, `api`, `worker`), Prisma schema/migrations with DB-level concurrency constraints.
- All M1–M7 APIs, BullMQ dispatch/timeout/offline workers, OpenAPI 3.1 Swagger UI (`/docs`), eval hooks, 100×300 stress test, and load simulator.
- Vercel and Render deployment configs.

### Future Improvements (Not Yet Implemented)
- **Durable SSE replay:** Replacing ephemeral Redis Pub/Sub with Redis Streams (`XADD`/`XREAD`) for exact `Last-Event-ID` event replay.
- **Dedicated SSE host:** Hosting the API (or a dedicated streaming service) on a persistent Node.js host if uninterrupted multi-minute SSE connections are required without serverless reconnects.
- **Road-network ETA:** Integrating a routing API (e.g., OSRM/Google Maps) instead of straight-line Haversine distance.
- **Promised delivery SLA:** Storing explicit promised timestamps on orders so delay calculation compares against real customer SLAs rather than operational reference thresholds.
- **Dead-letter queue processor & observability:** Dedicated dashboard/alerting over failed BullMQ jobs and OpenTelemetry tracing.
- **Periodic `AWAITING_DISPATCH` re-scanner:** Automatically re-enqueuing awaiting orders when new riders come online or existing riders free capacity.
- **Menu management CRUD API & admin bootstrap CLI:** Currently menus and admins are seeded directly via Prisma or eval hooks.
