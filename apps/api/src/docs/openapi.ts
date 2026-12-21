/**
 * OpenAPI 3.1.0 specification reflecting the exact implemented Tomato Live API.
 * Every path, schema, header, role check, and error code matches the runtime code.
 */
export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live Backend API',
    version: '0.1.0',
    description:
      'Order Dispatch and Live Tracking Backend API supporting JWT role-based auth, server-side priced idempotent orders, rider location ingestion with Redis GEO, asynchronous BullMQ dispatch and 30s offers, raw-body HMAC-SHA256 payment webhooks, real-time SSE tracking via Redis Pub/Sub, Gemini function-calling AI support, and evaluation hooks.',
  },
  servers: [
    {
      url: '/',
      description: 'Current server origin',
    },
    {
      url: 'http://localhost:3000',
      description: 'Local development server',
    },
  ],
  tags: [
    { name: 'Health', description: 'Service liveness check' },
    { name: 'Auth', description: 'Registration, login, and authenticated profile' },
    { name: 'Admin', description: 'Administrator-only endpoints' },
    { name: 'Orders', description: 'Order creation, status state machine, and retrieval' },
    { name: 'Tracking', description: 'Real-time Server-Sent Events (SSE) order tracking' },
    { name: 'Riders', description: 'Rider location ingestion and dispatch offer lifecycle' },
    { name: 'Payments', description: 'Raw-body HMAC-SHA256 verified payment webhooks' },
    { name: 'Support', description: 'Gemini AI support with authorized backend tool calling' },
    { name: 'Evaluation', description: 'Guarded automated assessment actor seeding' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'HS256 JWT returned by /api/auth/register, /api/auth/login, or /api/eval/actors. Carries sub (user id), role, and role-specific profile id (customerId, restaurantId, or riderId).',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        required: ['success', 'error'],
        properties: {
          success: { type: 'boolean', const: false },
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: {
                type: 'string',
                enum: [
                  'VALIDATION_ERROR',
                  'UNAUTHORIZED',
                  'FORBIDDEN',
                  'NOT_FOUND',
                  'CONFLICT',
                  'INVALID_STATE_TRANSITION',
                  'IDEMPOTENCY_CONFLICT',
                  'PAYMENT_REQUIRED',
                  'SIGNATURE_INVALID',
                  'TIMESTAMP_EXPIRED',
                  'REPLAY_DETECTED',
                  'OFFER_EXPIRED',
                  'CAPACITY_EXCEEDED',
                  'RATE_LIMITED',
                  'INTERNAL_ERROR',
                ],
              },
              message: { type: 'string' },
              details: {},
            },
          },
        },
        example: {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request payload',
          },
        },
      },
      UserRole: {
        type: 'string',
        enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'],
      },
      OrderStatus: {
        type: 'string',
        enum: [
          'PLACED',
          'ACCEPTED',
          'READY',
          'AWAITING_DISPATCH',
          'PICKED_UP',
          'DELIVERED',
          'CANCELLED',
        ],
      },
      PaymentStatus: {
        type: 'string',
        enum: ['PENDING', 'SUCCEEDED', 'FAILED'],
      },
      SafeUser: {
        type: 'object',
        required: ['id', 'name', 'email', 'role', 'createdAt', 'profile'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          email: { type: 'string', format: 'email' },
          role: { $ref: '#/components/schemas/UserRole' },
          createdAt: { type: 'string', format: 'date-time' },
          profile: {
            type: ['object', 'null'],
            description: 'Role-specific profile object (customerId, restaurant details, or rider capacity/load), or null for ADMIN.',
          },
        },
      },
      OrderResponse: {
        type: 'object',
        required: [
          'id',
          'status',
          'total',
          'paymentStatus',
          'customerId',
          'restaurantId',
          'assignedRiderId',
          'pickupLatitude',
          'pickupLongitude',
          'deliveryLatitude',
          'deliveryLongitude',
          'items',
          'createdAt',
          'updatedAt',
        ],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          total: { type: 'number', description: 'Trusted server-side calculated order total.' },
          paymentStatus: { $ref: '#/components/schemas/PaymentStatus' },
          customerId: { type: 'string', format: 'uuid' },
          restaurantId: { type: 'string', format: 'uuid' },
          assignedRiderId: { type: ['string', 'null'], format: 'uuid' },
          pickupLatitude: { type: 'number' },
          pickupLongitude: { type: 'number' },
          deliveryLatitude: { type: 'number' },
          deliveryLongitude: { type: 'number' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'name', 'quantity', 'unitPrice'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                name: { type: 'string' },
                quantity: { type: 'integer', minimum: 1 },
                unitPrice: { type: 'number' },
              },
            },
          },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
        example: {
          id: '2c52d6db-3605-48a8-8d04-7570911069d3',
          status: 'PLACED',
          total: 250,
          paymentStatus: 'PENDING',
          customerId: 'b6ec8de5-6a8f-4f5a-95c5-f215d2d29712',
          restaurantId: 'c45c1719-97a0-48aa-9549-65c294f281a2',
          assignedRiderId: null,
          pickupLatitude: 16.5062,
          pickupLongitude: 80.648,
          deliveryLatitude: 16.515,
          deliveryLongitude: 80.66,
          items: [
            {
              id: '5f85a6f2-2860-4d30-9f56-3dc57cc6f58b',
              name: 'Eval Combo Meal',
              quantity: 1,
              unitPrice: 250,
            },
          ],
          createdAt: '2026-12-21T10:00:00.000Z',
          updatedAt: '2026-12-21T10:00:00.000Z',
        },
      },
      TrackingEventPayload: {
        type: 'object',
        required: [
          'order_id',
          'status',
          'payment_status',
          'assignment',
          'rider',
          'distance_km',
          'eta_minutes',
          'eta_target',
          'eta_note',
          'snapshot',
          'reconnected_from_event_id',
          'timestamp',
        ],
        properties: {
          order_id: { type: 'string', format: 'uuid' },
          status: { $ref: '#/components/schemas/OrderStatus' },
          payment_status: { $ref: '#/components/schemas/PaymentStatus' },
          assignment: {
            type: 'object',
            properties: {
              rider_id: { type: ['string', 'null'], format: 'uuid' },
              assigned_at: { type: ['string', 'null'], format: 'date-time' },
            },
          },
          rider: {
            type: ['object', 'null'],
            properties: {
              id: { type: 'string', format: 'uuid' },
              latitude: { type: 'number' },
              longitude: { type: 'number' },
              recorded_at: { type: 'string', format: 'date-time' },
              is_stale: { type: 'boolean' },
            },
          },
          distance_km: { type: ['number', 'null'] },
          eta_minutes: { type: ['integer', 'null'] },
          eta_target: { type: ['string', 'null'], enum: ['pickup', 'delivery', null] },
          eta_note: { type: ['string', 'null'], enum: ['straight-line estimate', null] },
          snapshot: { type: 'boolean' },
          reconnected_from_event_id: { type: ['string', 'null'] },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
    },
    responses: {
      BadRequest: {
        description: 'Validation error or malformed request',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
      Unauthorized: {
        description: 'Missing, invalid, or expired JWT or webhook signature',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
      Forbidden: {
        description: 'Authenticated actor lacks role or ownership permission',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
      NotFound: {
        description: 'Requested resource not found or disabled',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
      Conflict: {
        description: 'State transition, idempotency, offer expiry, capacity, or replay conflict',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
      RateLimited: {
        description: 'Rate limit exceeded',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/ErrorResponse' },
          },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'API health check',
        responses: {
          '200': {
            description: 'Service is healthy',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['success', 'service', 'status', 'timestamp'],
                  properties: {
                    success: { type: 'boolean', const: true },
                    service: { type: 'string' },
                    status: { type: 'string' },
                    timestamp: { type: 'string', format: 'date-time' },
                  },
                },
                example: {
                  success: true,
                  service: 'tomato-live-api',
                  status: 'ok',
                  timestamp: '2026-12-21T10:00:00.000Z',
                },
              },
            },
          },
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a CUSTOMER, RESTAURANT, or RIDER account',
        description: 'ADMIN accounts cannot be self-registered via this public endpoint. Rate limited (100 req / 15 min outside tests).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                oneOf: [
                  {
                    type: 'object',
                    required: ['name', 'email', 'password', 'role'],
                    properties: {
                      name: { type: 'string', minLength: 2, maxLength: 120 },
                      email: { type: 'string', format: 'email' },
                      password: { type: 'string', minLength: 8, maxLength: 128 },
                      role: { type: 'string', const: 'CUSTOMER' },
                    },
                  },
                  {
                    type: 'object',
                    required: ['name', 'email', 'password', 'role', 'restaurantName', 'latitude', 'longitude'],
                    properties: {
                      name: { type: 'string', minLength: 2, maxLength: 120 },
                      email: { type: 'string', format: 'email' },
                      password: { type: 'string', minLength: 8, maxLength: 128 },
                      role: { type: 'string', const: 'RESTAURANT' },
                      restaurantName: { type: 'string', minLength: 2, maxLength: 160 },
                      latitude: { type: 'number', minimum: -90, maximum: 90 },
                      longitude: { type: 'number', minimum: -180, maximum: 180 },
                    },
                  },
                  {
                    type: 'object',
                    required: ['name', 'email', 'password', 'role'],
                    properties: {
                      name: { type: 'string', minLength: 2, maxLength: 120 },
                      email: { type: 'string', format: 'email' },
                      password: { type: 'string', minLength: 8, maxLength: 128 },
                      role: { type: 'string', const: 'RIDER' },
                      capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
                    },
                  },
                ],
              },
              example: {
                name: 'Alice Customer',
                email: 'alice@example.com',
                password: 'StrongPassword123!',
                role: 'CUSTOMER',
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Account created and JWT issued',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        token: { type: 'string' },
                        user: { $ref: '#/components/schemas/SafeUser' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '409': { $ref: '#/components/responses/Conflict' },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate any user role (CUSTOMER, RESTAURANT, RIDER, ADMIN)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 1, maxLength: 128 },
                },
              },
              example: {
                email: 'alice@example.com',
                password: 'StrongPassword123!',
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Authenticated successfully',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        token: { type: 'string' },
                        user: { $ref: '#/components/schemas/SafeUser' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Return profile of the authenticated user',
        security: [{ bearerAuth: [] }],
        responses: {
          '200': {
            description: 'Authenticated user profile',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        user: { $ref: '#/components/schemas/SafeUser' },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/admin/users': {
      get: {
        tags: ['Admin'],
        summary: 'List registered users (ADMIN only)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: {
          '200': {
            description: 'Paginated safe user listing (excludes passwordHash)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        users: { type: 'array', items: { type: 'object' } },
                        total: { type: 'integer' },
                      },
                    },
                  },
                },
              },
            },
          },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order (CUSTOMER only)',
        description:
          'Computes totals exclusively from PostgreSQL menu_items prices (any client-supplied prices or totals are stripped). Supports race-safe PostgreSQL idempotency via the Idempotency-Key header.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            description: 'Optional per-customer key (1-128 chars). Reusing with the same payload replays the original order (200 + Idempotent-Replay: true). Reusing with a different payload returns 409 IDEMPOTENCY_CONFLICT.',
            schema: { type: 'string', minLength: 1, maxLength: 128 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurantId', 'deliveryLatitude', 'deliveryLongitude', 'items'],
                properties: {
                  restaurantId: { type: 'string', format: 'uuid' },
                  deliveryLatitude: { type: 'number', minimum: -90, maximum: 90 },
                  deliveryLongitude: { type: 'number', minimum: -180, maximum: 180 },
                  items: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 50,
                    items: {
                      type: 'object',
                      required: ['menuItemId', 'quantity'],
                      properties: {
                        menuItemId: { type: 'string', format: 'uuid' },
                        quantity: { type: 'integer', minimum: 1, maximum: 50 },
                      },
                    },
                  },
                },
              },
              example: {
                restaurantId: 'c45c1719-97a0-48aa-9549-65c294f281a2',
                deliveryLatitude: 16.515,
                deliveryLongitude: 80.66,
                items: [{ menuItemId: '5f85a6f2-2860-4d30-9f56-3dc57cc6f58b', quantity: 1 }],
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '200': {
            description: 'Idempotent replay of original order (header Idempotent-Replay: true)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details (owning customer, owning restaurant, assigned rider, or ADMIN)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Order details including id, status, and numeric total',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status',
        description:
          'Enforces state machine (PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, AWAITING_DISPATCH, CANCELLED), payment precondition before ACCEPTED, and role ownership. Enqueues asynchronous BullMQ dispatch when reaching READY and publishes Redis Pub/Sub tracking events post-commit. Cancelling releases pending reservations; delivering releases rider active load.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: { $ref: '#/components/schemas/OrderStatus' },
                },
              },
              example: { status: 'READY' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Order status updated',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderResponse' } } },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Real-time order tracking via Server-Sent Events (SSE)',
        description:
          'Opens a text/event-stream backed by Redis Pub/Sub. Ownership is checked before SSE headers are sent. Emits named events: order.status, rider.assignment, rider.location, and order.completed. Sends heartbeat comment frames every SSE_HEARTBEAT_SECONDS (default 15s). Supports Last-Event-ID by emitting a fresh authoritative snapshot (snapshot: true, reconnected_from_event_id); Redis Pub/Sub does not replay missed historical events. ETA is a straight-line Haversine estimate using AVERAGE_RIDER_SPEED_KMH and returns null when rider coordinates are missing, stale, or the order is terminal. Serverless hosts (e.g., Vercel) limit SSE stream lifetimes; clients should reconnect with Last-Event-ID.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          {
            name: 'Last-Event-ID',
            in: 'header',
            required: false,
            description: 'Last received monotonic SSE event ID. Triggers a fresh authoritative snapshot on reconnect.',
            schema: { type: 'string' },
          },
        ],
        responses: {
          '200': {
            description: 'SSE stream opened (Content-Type: text/event-stream; charset=utf-8)',
            content: {
              'text/event-stream': {
                schema: { $ref: '#/components/schemas/TrackingEventPayload' },
                example:
                  'id: 7\nevent: rider.location\ndata: {"order_id":"2c52d6db-3605-48a8-8d04-7570911069d3","status":"PICKED_UP","payment_status":"SUCCEEDED","assignment":{"rider_id":"...","assigned_at":"2026-12-21T09:45:00.000Z"},"rider":{"id":"...","latitude":16.512,"longitude":80.652,"recorded_at":"2026-12-21T09:46:05.000Z","is_stale":false},"distance_km":1.995,"eta_minutes":6,"eta_target":"delivery","eta_note":"straight-line estimate","snapshot":false,"reconnected_from_event_id":null,"timestamp":"2026-12-21T09:46:05.120Z"}\n\n',
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS location update (self RIDER or ADMIN)',
        description:
          'Persists location history in PostgreSQL, advances lastLocationAt monotonically using GREATEST(), stores fresh latest coordinates in Redis GEO, marks rider online, and publishes order-scoped rider.location tracking events.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['latitude', 'longitude'],
                properties: {
                  latitude: { type: 'number', minimum: -90, maximum: 90 },
                  longitude: { type: 'number', minimum: -180, maximum: 180 },
                  timestamp: {
                    type: 'string',
                    format: 'date-time',
                    description: 'Optional ISO-8601 timestamp (cannot be more than 60s in the future).',
                  },
                },
              },
              example: { latitude: 16.5062, longitude: 80.648 },
            },
          },
        },
        responses: {
          '200': {
            description: 'Location recorded',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        locationId: { type: 'string', format: 'uuid' },
                        riderId: { type: 'string', format: 'uuid' },
                        latitude: { type: 'number' },
                        longitude: { type: 'number' },
                        recordedAt: { type: 'string', format: 'date-time' },
                        isOnline: { type: 'boolean' },
                        lastLocationAt: { type: ['string', 'null'], format: 'date-time' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active unexpired dispatch offers for a rider (self RIDER or ADMIN)',
        description: 'Returns the exact assessment contract { "offers": [{ "offer_id": "...", "order_id": "..." }] }.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: {
          '200': {
            description: 'Active pending dispatch offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['offers'],
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['offer_id', 'order_id'],
                        properties: {
                          offer_id: { type: 'string', format: 'uuid' },
                          order_id: { type: 'string', format: 'uuid' },
                        },
                      },
                    },
                  },
                },
                example: {
                  offers: [
                    {
                      offer_id: '7d1b9c6e-91a4-4f2d-9f4e-77d0b81d6910',
                      order_id: '2c52d6db-3605-48a8-8d04-7570911069d3',
                    },
                  ],
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept a dispatch offer atomically (self RIDER or ADMIN)',
        description:
          'Locks rows in global order (orders → riders → dispatch_offers), converts reservedLoad into activeLoad, creates the unique Assignment, handles duplicate accepts idempotently, rejects expired/cancelled/full-capacity offers, and publishes rider.assignment post-commit.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        responses: {
          '200': {
            description: 'Offer accepted (or idempotently replayed)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        offer_id: { type: 'string', format: 'uuid' },
                        order_id: { type: 'string', format: 'uuid' },
                        rider_id: { type: 'string', format: 'uuid' },
                        assignment_id: { type: 'string', format: 'uuid' },
                        status: { type: 'string', const: 'ACCEPTED' },
                        assigned_at: { type: 'string', format: 'date-time' },
                        idempotent_replay: { type: 'boolean' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Process HMAC-SHA256 signed payment webhook',
        description:
          'Reads the exact raw request body bytes (mounted before express.json()). Verifies X-Signature formatted as t=<unix seconds>,v1=<hex HMAC-SHA256> computed as HMAC-SHA256(WEBHOOK_SECRET, "<t>.<rawBody>") using timing-safe comparison and WEBHOOK_TOLERANCE_SECONDS (default 300s). Guards replay via UNIQUE(provider_event_id) in payment_events, checks exact Decimal amount match against order.total, and updates payment_events + orders atomically.',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            description: 't=<unix seconds>,v1=<hex HMAC-SHA256>',
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', minLength: 1, maxLength: 200 },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string', format: 'uuid' },
                      amount: { type: 'number', minimum: 0 },
                    },
                  },
                },
              },
              example: {
                id: 'event_123',
                type: 'payment.succeeded',
                data: {
                  order_id: '2c52d6db-3605-48a8-8d04-7570911069d3',
                  amount: 250,
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Webhook verified and processed atomically',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', const: true },
                    data: {
                      type: 'object',
                      properties: {
                        eventId: { type: 'string' },
                        orderId: { type: 'string', format: 'uuid' },
                        eventType: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                        paymentStatus: { $ref: '#/components/schemas/PaymentStatus' },
                        processedAt: { type: 'string', format: 'date-time' },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '404': { $ref: '#/components/responses/NotFound' },
          '409': { $ref: '#/components/responses/Conflict' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask AI support about an authorized order (Gemini tool calling + DB fallback)',
        description:
          'Uses Google Gemini (@google/genai) function calling over 4 strict allowlisted backend tools: getOrderStatus, getRiderLocation, calculateOrderDelay, and classifyDelayReason. Identity is derived exclusively from the JWT (extra identity fields are stripped). Bounded to 4 turns / 6 tool calls. When GEMINI_API_KEY is missing or Gemini fails, automatically returns a factual database-grounded fallback response (mode: "fallback"). Rate limited (30 req / min outside tests).',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  question: { type: 'string', minLength: 3, maxLength: 1000 },
                  order_id: {
                    type: 'string',
                    format: 'uuid',
                    description: 'Optional order UUID (still verified against JWT ownership). Omit to use the caller\'s latest accessible order.',
                  },
                },
              },
              example: { question: 'Where is my order?' },
            },
          },
        },
        responses: {
          '200': {
            description: 'Grounded support response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['answer', 'order_id', 'evidence', 'tools_used', 'mode'],
                  properties: {
                    answer: { type: 'string' },
                    order_id: { type: ['string', 'null'], format: 'uuid' },
                    evidence: { type: 'object' },
                    tools_used: {
                      type: 'array',
                      items: {
                        type: 'string',
                        enum: [
                          'getOrderStatus',
                          'getRiderLocation',
                          'calculateOrderDelay',
                          'classifyDelayReason',
                        ],
                      },
                    },
                    mode: { type: 'string', enum: ['gemini', 'fallback'] },
                  },
                },
                example: {
                  answer: 'Order 2c52d6db-3605-48a8-8d04-7570911069d3 is currently PICKED_UP (payment: SUCCEEDED). Latest rider location recorded at ... Straight-line ETA to delivery: approximately 6 minute(s).',
                  order_id: '2c52d6db-3605-48a8-8d04-7570911069d3',
                  evidence: {
                    status: 'PICKED_UP',
                    payment_status: 'SUCCEEDED',
                  },
                  tools_used: ['getOrderStatus', 'getRiderLocation'],
                  mode: 'fallback',
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '401': { $ref: '#/components/responses/Unauthorized' },
          '403': { $ref: '#/components/responses/Forbidden' },
          '404': { $ref: '#/components/responses/NotFound' },
          '429': { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create real evaluation actors and JWT tokens (guarded by ENABLE_EVAL_ENDPOINTS=true)',
        description:
          'Returns 404 when ENABLE_EVAL_ENDPOINTS is not true (defaults to false in env validation). Creates real riders (with deterministic golden-angle locations near the target coordinates in PostgreSQL + Redis GEO), restaurants (with a default 250.00 MenuItem), and customers with unique cryptographically random bcrypt-hashed passwords. Never logs passwords or tokens.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
                  restaurants: { type: 'integer', minimum: 0, maximum: 100, default: 0 },
                  customers: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
                  near: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      lat: { type: 'number', minimum: -90, maximum: 90 },
                      lng: { type: 'number', minimum: -180, maximum: 180 },
                    },
                  },
                  rider_capacity: { type: 'integer', minimum: 1, maximum: 20, default: 2 },
                },
              },
              example: {
                riders: 10,
                restaurants: 2,
                customers: 3,
                near: { lat: 16.5062, lng: 80.648 },
                rider_capacity: 2,
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Evaluation actors created',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers'],
                  properties: {
                    riders: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token', 'capacity'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                          capacity: { type: 'integer' },
                        },
                      },
                    },
                    restaurants: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                        },
                      },
                    },
                    customers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['id', 'token'],
                        properties: {
                          id: { type: 'string', format: 'uuid' },
                          token: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': { $ref: '#/components/responses/BadRequest' },
          '404': { $ref: '#/components/responses/NotFound' },
        },
      },
    },
  },
} as const;
