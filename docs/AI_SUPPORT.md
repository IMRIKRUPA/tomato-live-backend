# AI Support API (`POST /api/support/ask`)

Answers order-status, live-location, ETA, delay, and delay-reason questions using **Google Gemini (`@google/genai`) function/tool calling** grounded exclusively in real PostgreSQL and Redis data.

## Endpoint & Authentication

`POST /api/support/ask`

- Requires `Authorization: Bearer <JWT>`.
- User identity (`id`, `role`, `customerId`/`restaurantId`/`riderId`) is derived **exclusively from the JWT**.
- Unknown client body fields (such as `customer_id`, `rider_id`, or `role`) are stripped by Zod.
- Rate-limited (`30` requests/min in production/development).

## Ownership Rules

- **Customer:** own orders only
- **Restaurant:** own orders only
- **Rider:** assigned orders only
- **Admin:** any order

Explicitly requesting an unauthorized `order_id` returns `403 FORBIDDEN` before Gemini is ever called.

## Request Example

```json
{
  "question": "Where is my order?"
}
```

Optional order hint (still verified against JWT ownership):

```json
{
  "question": "Why is my order late?",
  "order_id": "2c52d6db-3605-48a8-8d04-7570911069d3"
}
```

## Response Example

```json
{
  "answer": "Your order is currently PICKED_UP and the rider is on the way (straight-line ETA estimate provided).",
  "order_id": "2c52d6db-3605-48a8-8d04-7570911069d3",
  "evidence": {
    "status": "PICKED_UP",
    "payment_status": "SUCCEEDED",
    "rider_location": {
      "available": true,
      "latitude": 16.512,
      "longitude": 80.652,
      "recorded_at": "2026-12-21T09:50:00.000Z",
      "is_stale": false,
      "distance_km": 1.995,
      "eta_minutes": 6,
      "eta_target": "delivery",
      "eta_note": "straight-line estimate"
    }
  },
  "tools_used": ["getOrderStatus", "getRiderLocation"],
  "mode": "gemini"
}
```

`mode` is `"gemini"` when answered by Gemini tool calling, or `"fallback"` when answered directly by the database-grounded fallback.

## Authorized Backend Tools

Gemini may request **only** these 4 allowlisted tools (arbitrary SQL or unrecognized tool names are rejected):

1. **`getOrderStatus(orderId?)`** — Real status, payment status, item count, total, assigned rider ID, and timestamps from PostgreSQL.
2. **`getRiderLocation(orderId?)`** — Latest real coordinates (Redis GEO with PostgreSQL fallback), staleness flag, straight-line Haversine distance, and ETA. Returns `available: false` with `null` coordinates when missing or stale.
3. **`calculateOrderDelay(orderId?)`** — Measures elapsed duration from real database timestamps and compares strictly against a documented operational reference threshold (`45` min). Always sets `has_promised_delivery_time: false` and `evidence_sufficient: false` when data is insufficient.
4. **`classifyDelayReason(orderId?)`** — Classifies delays strictly from real evidence into:
   - `PAYMENT_DELAY`
   - `RESTAURANT_PREPARATION_DELAY`
   - `RIDER_ASSIGNMENT_DELAY`
   - `RIDER_TRAVEL_DELAY`
   - `LOCATION_UPDATE_DELAY`
   - `NO_DELAY_DETECTED`
   - `INSUFFICIENT_EVIDENCE`

Tool-call loops are bounded (`MAX_TOOL_TURNS = 4`, `MAX_TOTAL_TOOL_CALLS = 6`), and the model cannot switch to a different order than the caller's authorized order.

## Configuration

Set in `.env` (never hardcode secrets):

```env
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.5-flash
```

## Fallback Behavior

If `GEMINI_API_KEY` is missing, Gemini returns an error/timeout, or Gemini produces empty output, the endpoint seamlessly executes the same authorized backend tools and returns a concise, factual, database-grounded answer with `"mode": "fallback"`. Internal errors, credentials, stack traces, and API keys are never exposed.
