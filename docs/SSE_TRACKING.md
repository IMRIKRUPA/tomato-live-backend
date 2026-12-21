# Real-Time Order Tracking (SSE) API

## Endpoint

`GET /api/orders/:id/track`

Streams real-time order status, rider assignment, rider location, and straight-line ETA updates using **Server-Sent Events (SSE)** backed by **Redis Pub/Sub**.

## Authorization

Requires a valid `Authorization: Bearer <JWT>` header. Ownership checks run **before** SSE headers are sent, returning standard JSON errors (`401`, `400`, `403`, `404`):

- **Customer:** own orders only
- **Restaurant:** own orders only
- **Rider:** assigned orders only
- **Admin:** any order

## Example Client Connection

Using `curl`:

```bash
curl -N \
  -H "Authorization: Bearer <JWT>" \
  -H "Accept: text/event-stream" \
  http://localhost:3000/api/orders/<ORDER_UUID>/track
```

Reconnecting with `Last-Event-ID`:

```bash
curl -N \
  -H "Authorization: Bearer <JWT>" \
  -H "Last-Event-ID: 12" \
  http://localhost:3000/api/orders/<ORDER_UUID>/track
```

## Response Headers

- `Content-Type: text/event-stream; charset=utf-8`
- `Cache-Control: no-cache, no-transform`
- `Connection: keep-alive`
- `X-Accel-Buffering: no` (disables reverse-proxy buffering)

## Event Names

| Event | Trigger |
|-------|---------|
| `order.status` | Initial snapshot for active orders, and after any committed order status update |
| `rider.assignment` | After a rider accepts a dispatch offer (skipped on idempotent duplicate accepts) |
| `rider.location` | After a rider assigned to the order submits a location update |
| `order.completed` | Immediately on connection if already `DELIVERED`/`CANCELLED`, or after transitioning to a terminal status (stream closes cleanly afterward) |

## Payload Example

```text
id: 7
event: rider.location
data: {"order_id":"...","status":"PICKED_UP","payment_status":"SUCCEEDED","assignment":{"rider_id":"...","assigned_at":"2026-12-21T09:45:00.000Z"},"rider":{"id":"...","latitude":16.512,"longitude":80.652,"recorded_at":"2026-12-21T09:46:05.000Z","is_stale":false},"distance_km":1.995,"eta_minutes":6,"eta_target":"delivery","eta_note":"straight-line estimate","snapshot":false,"reconnected_from_event_id":null,"timestamp":"2026-12-21T09:46:05.120Z"}
```

No sensitive fields (passwords, hashes, emails, payment secrets, signatures, or JWTs) are ever emitted.

## Heartbeat Behavior

The server emits an SSE comment frame every `SSE_HEARTBEAT_SECONDS` (default: `15` seconds) to keep intermediate proxies and load balancers from closing idle connections:

```text
: heartbeat 2026-12-21T09:46:20.000Z
```

## Event IDs & `Last-Event-ID` Reconnection

- Every event receives a unique, strictly monotonically increasing integer ID per order generated with Redis `INCR tracking:order:<orderId>:seq`.
- Redis Pub/Sub is ephemeral and **does not retain or replay missed events**.
- When a client reconnects with `Last-Event-ID`, the server sends a **fresh authoritative state snapshot** from PostgreSQL + Redis GEO (`snapshot: true`, `reconnected_from_event_id: "<id>"`) rather than pretending missed events were replayed.
- All clients for the same order share a single multiplexed Redis `SUBSCRIBE` channel per API process; subscriptions and timers are automatically cleaned up when clients disconnect.

## ETA Assumptions & Limitations

- Distance is computed using the **Haversine straight-line formula** (not road-network routing, traffic, or turn-by-turn navigation).
- Target coordinates switch automatically:
  - Before `PICKED_UP` → restaurant pickup coordinates (`eta_target: "pickup"`)
  - At `PICKED_UP` → customer delivery coordinates (`eta_target: "delivery"`)
- Speed defaults to `AVERAGE_RIDER_SPEED_KMH` (`20` km/h) and is configurable via environment variables.
- When rider coordinates are **missing**, **stale** (older than `RIDER_OFFLINE_SECONDS`, or rider offline), or the order is terminal (`DELIVERED`/`CANCELLED`), `distance_km`, `eta_minutes`, and `eta_target` are returned as `null`.
- Serverless hosting (e.g., Vercel) imposes per-request execution timeouts on long-lived SSE streams; clients should reconnect using `Last-Event-ID` when a stream closes.
