# Evaluation Hooks, Concurrency Stress Test & Load Simulator

## 1. Evaluation Endpoint (`POST /api/eval/actors`)

Guard: **Enabled only when `ENABLE_EVAL_ENDPOINTS=true`**. When disabled (the default in production), the endpoint returns `404 NOT_FOUND`.

### Request Schema

```json
{
  "riders": 100,
  "restaurants": 10,
  "customers": 20,
  "near": {
    "lat": 16.5062,
    "lng": 80.6480
  },
  "rider_capacity": 2
}
```

Bounds:
- `riders`: integer `0..500`
- `restaurants`: integer `0..100`
- `customers`: integer `0..500`
- At least one of `riders`, `restaurants`, or `customers` must be `> 0`.
- `near.lat`: finite number `-90..90`
- `near.lng`: finite number `-180..180`
- `rider_capacity`: integer `1..20` (default `2`)

### Exact Response Schema (`201 Created`)

```json
{
  "riders": [
    {
      "id": "uuid",
      "token": "jwt",
      "capacity": 2
    }
  ],
  "restaurants": [
    {
      "id": "uuid",
      "token": "jwt"
    }
  ],
  "customers": [
    {
      "id": "uuid",
      "token": "jwt"
    }
  ]
}
```

### Security & Determinism Notes

- Each actor is created in PostgreSQL with a unique cryptographically random password hashed via `bcrypt` (never logged or returned).
- Valid HS256 JWT tokens are generated for each actor (never logged).
- Rider initial locations are placed deterministically using a golden-angle distribution within ~0.15–1.5 km of `near` and written to both PostgreSQL `rider_locations` and Redis GEO (`riders:geo`).
- Each restaurant is seeded with a default `MenuItem` (`"Eval Combo Meal"`, price `250.00`) so orders can use trusted server-side pricing.
- Every call uses a unique batch prefix (`<timestamp>-<random>`) in synthetic emails so repeated calls do not collide with unique email constraints. **Disable `ENABLE_EVAL_ENDPOINTS=false` in production** once automated evaluation is complete.

---

## 2. 100-Rider / 300-Order Concurrency Stress Test

File: `tests/stress/dispatch-100x300.stress.test.ts` (isolated via `vitest.stress.config.ts` so normal `npm test` stays fast).

Run it with:

```bash
npm run test:stress
```

What it verifies:
- Spawns **100 riders** (capacity `2` each = `200` total concurrent slots), **10 restaurants**, and **20 customers** via `createEvalActors`.
- Creates **300 eligible `READY` + paid orders**.
- Runs **6 concurrent dispatch workers** plus injected duplicate dispatch jobs.
- Deliberately expires **10 offers**, verifies `runOverdueOffersSweep()` releases reservations exactly once, confirms late accepts return `409 OFFER_EXPIRED`, and re-dispatches freed orders.
- Runs concurrent offer accepts (including duplicate accepts on every 5th offer).
- Verifies PostgreSQL invariants:
  - Zero double assignments per order
  - Zero rider capacity violations (`active_load + reserved_load <= capacity`)
  - Exact reconciliation between `riders.active_load` / `riders.reserved_load` and actual `assignments` / `PENDING` `dispatch_offers`
  - Cleans up all created PostgreSQL records and Redis GEO keys afterward

---

## 3. Configurable Load Simulator (`scripts/simulate.ts`)

Run a quick local smoke simulation:

```bash
npm run simulate -- --riders 20 --restaurants 4 --customers 10 --orders 40 --concurrency 6 --capacity 2 --duration 30
```

Run a larger simulation (100 riders, 200 orders):

```bash
npm run simulate -- --riders 100 --restaurants 10 --customers 20 --orders 200 --concurrency 10 --capacity 2 --duration 120
```

Supported flags:
- `--riders <n>` (default `20`)
- `--restaurants <n>` (default `4`)
- `--customers <n>` (default `10`)
- `--orders <n>` (default `40`)
- `--concurrency <n>` (default `8`)
- `--capacity <n>` (default `2`)
- `--duration <seconds>` (default `60`)
- `--lat <num>` / `--lng <num>` (default `16.5062, 80.6480`)
- `--base-url <url>` (optional — targets an already running API server; when omitted, starts an embedded local API server and drives the real dispatch processor inline)
- `--keep-data` (skip cleanup after run)

Metrics printed (JSON):
- `durationSeconds`, `totalRequests`, `throughputReqPerSec`
- `locationUpdates`, `ordersCreated`, `ordersPaid`, `ordersReady`, `assignmentsCompleted`, `ordersDelivered`
- `failedRequests`, `avgLatencyMs`, `p95LatencyMs`
- `duplicateAssignments`, `capacityViolations`

Never logs JWT tokens, passwords, or webhook secrets. Supports graceful `SIGINT`/`SIGTERM` shutdown with cleanup.

### Known Limitations

- When `--base-url` is passed (external server mode), the simulator exercises HTTP actor creation, location pings, order creation, HMAC payment webhooks, and restaurant status transitions, but does not poll rider offers externally to avoid inventing worker timing assumptions.
- Default embedded mode runs the real HTTP routes against local PostgreSQL + Redis and invokes `processOrderDispatch` inline to measure full end-to-end lifecycle latency.
