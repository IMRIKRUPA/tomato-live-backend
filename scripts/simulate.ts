import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  disconnectRedisClient,
  getRedisClient,
  prisma,
  REDIS_KEYS,
  removeRiderGeoLocations,
} from '@tomato-live/shared';
import { createApp } from '../apps/api/src/app';
import { closeAllTrackingStreams } from '../apps/api/src/controllers/tracking.controller';
import { defaultTrackingBus } from '../apps/api/src/events/tracking.bus';
import { setDispatchPublisher } from '../apps/api/src/queues/dispatch.publisher';
import { processOrderDispatch } from '../apps/worker/src/processors/dispatch.processor';

interface SimulatorConfig {
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  concurrency: number;
  riderCapacity: number;
  durationSeconds: number;
  centerLat: number;
  centerLng: number;
  baseUrl?: string;
  keepData: boolean;
}

function parseArgs(argv: string[]): SimulatorConfig {
  const getNum = (flag: string, fallback: number): number => {
    const idx = argv.indexOf(flag);
    if (idx === -1 || idx + 1 >= argv.length) return fallback;
    const parsed = Number(argv[idx + 1]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const getStr = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx === -1 || idx + 1 >= argv.length) return undefined;
    return argv[idx + 1];
  };

  return {
    riders: Math.floor(getNum('--riders', 20)),
    restaurants: Math.floor(getNum('--restaurants', 4)),
    customers: Math.floor(getNum('--customers', 10)),
    orders: Math.floor(getNum('--orders', 40)),
    concurrency: Math.floor(getNum('--concurrency', 8)),
    riderCapacity: Math.floor(getNum('--capacity', 2)),
    durationSeconds: getNum('--duration', 60),
    centerLat: getNum('--lat', 16.5062),
    centerLng: getNum('--lng', 80.648),
    baseUrl: getStr('--base-url'),
    keepData: argv.includes('--keep-data'),
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
}

function signWebhookBody(secret: string, rawBody: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const hex = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${ts},v1=${hex}`;
}

async function runSimulation(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  const webhookSecret = process.env.WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error('WEBHOOK_SECRET must be set in environment to run the simulator');
  }

  let stopRequested = false;
  const handleSignal = (signal: string) => {
    console.info(`\nReceived ${signal}; finishing in-flight requests and cleaning up...`);
    stopRequested = true;
  };
  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  const redis = getRedisClient();
  let embeddedServer: http.Server | null = null;
  let baseUrl = config.baseUrl;

  if (!baseUrl) {
    // Use embedded HTTP server pointing to local PostgreSQL & Redis; run dispatch processor inline
    setDispatchPublisher({ enqueueOrderDispatch: async () => undefined });
    const app = createApp();
    embeddedServer = http.createServer(app);
    await new Promise<void>((resolve) => embeddedServer!.listen(0, '127.0.0.1', resolve));
    const addr = embeddedServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  const deadline = Date.now() + config.durationSeconds * 1000;
  const simStart = performance.now();
  const latenciesMs: number[] = [];
  let failedRequests = 0;
  let locationUpdates = 0;
  let ordersCreated = 0;
  let ordersPaid = 0;
  let ordersReady = 0;
  let assignmentsCompleted = 0;
  let ordersDelivered = 0;

  let actors: {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  } | null = null;
  const createdOrderIds: string[] = [];

  const timedFetch = async (
    url: string,
    init: RequestInit,
  ): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> => {
    const t0 = performance.now();
    try {
      const res = await fetch(url, init);
      latenciesMs.push(performance.now() - t0);
      const text = await res.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok) failedRequests += 1;
      return { ok: res.ok, status: res.status, body: parsed };
    } catch {
      latenciesMs.push(performance.now() - t0);
      failedRequests += 1;
      return { ok: false, status: 0, body: null };
    }
  };

  try {
    // 1. Spawn actors via POST /api/eval/actors (never log returned JWT tokens)
    const evalRes = await timedFetch(`${baseUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        riders: config.riders,
        restaurants: config.restaurants,
        customers: config.customers,
        near: { lat: config.centerLat, lng: config.centerLng },
        rider_capacity: config.riderCapacity,
      }),
    });
    if (!evalRes.ok || !evalRes.body) {
      throw new Error(`POST /api/eval/actors failed with status ${evalRes.status}`);
    }

    actors = evalRes.body as typeof actors;
    if (!actors) throw new Error('Failed to parse eval actors response');

    const restaurantMenuRows = await prisma.menuItem.findMany({
      where: { restaurantId: { in: actors.restaurants.map((r) => r.id) } },
      select: { id: true, restaurantId: true },
    });
    const menuByRest = new Map(restaurantMenuRows.map((m) => [m.restaurantId, m.id]));
    const riderTokenById = new Map(actors.riders.map((r) => [r.id, r.token]));

    // 2. Submit realistic moving rider location pings around center
    let riderIdx = 0;
    await Promise.all(
      Array.from({ length: Math.min(config.concurrency, actors.riders.length) }, async () => {
        while (!stopRequested && Date.now() < deadline) {
          const i = riderIdx++;
          if (i >= actors!.riders.length) break;
          const rider = actors!.riders[i];
          const jitterLat = config.centerLat + ((i % 11) - 5) * 0.0015;
          const jitterLng = config.centerLng + ((i % 9) - 4) * 0.0015;

          const ping = await timedFetch(`${baseUrl}/api/riders/${rider.id}/location`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({
              latitude: Number(jitterLat.toFixed(6)),
              longitude: Number(jitterLng.toFixed(6)),
            }),
          });
          if (ping.ok) locationUpdates += 1;
        }
      }),
    );

    // 3. Drive full order lifecycle concurrently: create -> pay webhook -> accept -> ready -> dispatch -> offer accept -> pick up -> deliver
    let orderCursor = 0;
    await Promise.all(
      Array.from({ length: config.concurrency }, async () => {
        while (!stopRequested && Date.now() < deadline) {
          const i = orderCursor++;
          if (i >= config.orders) break;

          const customer = actors!.customers[i % actors!.customers.length];
          const restaurant = actors!.restaurants[i % actors!.restaurants.length];
          const menuItemId = menuByRest.get(restaurant.id);
          if (!menuItemId) continue;

          const createRes = await timedFetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${customer.token}`,
              'Idempotency-Key': `sim-${Date.now()}-${i}`,
            },
            body: JSON.stringify({
              restaurantId: restaurant.id,
              deliveryLatitude: Number((config.centerLat + ((i % 13) - 6) * 0.002).toFixed(6)),
              deliveryLongitude: Number((config.centerLng + ((i % 11) - 5) * 0.002).toFixed(6)),
              items: [{ menuItemId, quantity: 1 }],
            }),
          });
          if (!createRes.ok || !createRes.body) continue;
          const orderId = createRes.body.id as string;
          const total = createRes.body.total as number;
          createdOrderIds.push(orderId);
          ordersCreated += 1;

          // Payment webhook
          const rawWebhook = JSON.stringify({
            id: `sim_evt_${crypto.randomBytes(6).toString('hex')}`,
            type: 'payment.succeeded',
            data: { order_id: orderId, amount: total },
          });
          const payRes = await timedFetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Signature': signWebhookBody(webhookSecret, rawWebhook),
            },
            body: rawWebhook,
          });
          if (!payRes.ok) continue;
          ordersPaid += 1;

          // Restaurant ACCEPTED -> READY
          const acceptOrder = await timedFetch(`${baseUrl}/api/orders/${orderId}/status`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${restaurant.token}`,
            },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          if (!acceptOrder.ok) continue;

          const readyOrder = await timedFetch(`${baseUrl}/api/orders/${orderId}/status`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${restaurant.token}`,
            },
            body: JSON.stringify({ status: 'READY' }),
          });
          if (!readyOrder.ok) continue;
          ordersReady += 1;

          // Dispatch via real processor (embedded mode) or poll offers (external worker mode)
          if (!config.baseUrl) {
            const dRes = await processOrderDispatch(
              {
                orderId,
                restaurantId: restaurant.id,
                pickupLatitude: createRes.body.pickupLatitude as number,
                pickupLongitude: createRes.body.pickupLongitude as number,
              },
              {
                redis,
                dispatchRadiusKm: 5,
                offerTimeoutSeconds: 30,
                riderOfflineSeconds: 120,
              },
            );
            if (dRes.status === 'offered') {
              const rToken = riderTokenById.get(dRes.riderId);
              if (!rToken) continue;

              const acceptOffer = await timedFetch(
                `${baseUrl}/api/riders/${dRes.riderId}/offers/${dRes.offerId}/accept`,
                {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${rToken}` },
                },
              );
              if (!acceptOffer.ok) continue;
              assignmentsCompleted += 1;

              const pickup = await timedFetch(`${baseUrl}/api/orders/${orderId}/status`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rToken}`,
                },
                body: JSON.stringify({ status: 'PICKED_UP' }),
              });
              if (!pickup.ok) continue;

              const deliver = await timedFetch(`${baseUrl}/api/orders/${orderId}/status`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${rToken}`,
                },
                body: JSON.stringify({ status: 'DELIVERED' }),
              });
              if (deliver.ok) ordersDelivered += 1;
            }
          }
        }
      }),
    );

    // 4. Verify zero duplicate assignments and zero capacity violations for this simulation
    const [duplicateRows, violatedRiders] = await Promise.all([
      createdOrderIds.length > 0
        ? prisma.$queryRaw<Array<{ order_id: string; cnt: bigint }>>`
            SELECT "order_id", COUNT(*) AS cnt
            FROM "assignments"
            WHERE "order_id" = ANY(${createdOrderIds}::text[])
            GROUP BY "order_id"
            HAVING COUNT(*) > 1
          `
        : Promise.resolve([]),
      prisma.$queryRaw<Array<{ id: string }>>`
        SELECT "id"
        FROM "riders"
        WHERE "id" = ANY(${actors.riders.map((r) => r.id)}::text[])
          AND ("active_load" + "reserved_load") > "capacity"
      `,
    ]);

    const totalSeconds = Math.max(0.001, (performance.now() - simStart) / 1000);
    const totalRequests = latenciesMs.length;
    console.info(
      JSON.stringify(
        {
          config: {
            riders: config.riders,
            restaurants: config.restaurants,
            customers: config.customers,
            orders: config.orders,
            concurrency: config.concurrency,
            riderCapacity: config.riderCapacity,
          },
          metrics: {
            durationSeconds: Number(totalSeconds.toFixed(2)),
            totalRequests,
            throughputReqPerSec: Number((totalRequests / totalSeconds).toFixed(2)),
            locationUpdates,
            ordersCreated,
            ordersPaid,
            ordersReady,
            assignmentsCompleted,
            ordersDelivered,
            failedRequests,
            avgLatencyMs: avg(latenciesMs),
            p95LatencyMs: percentile(latenciesMs, 95),
            duplicateAssignments: duplicateRows.length,
            capacityViolations: violatedRiders.length,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    if (!config.keepData && actors) {
      const riderIds = actors.riders.map((r) => r.id);
      if (riderIds.length > 0) {
        await removeRiderGeoLocations(redis, riderIds);
        await prisma.riderLocation.deleteMany({ where: { riderId: { in: riderIds } } });
      }
      if (createdOrderIds.length > 0) {
        await redis.del(...createdOrderIds.map((id) => REDIS_KEYS.orderTrackingSeq(id)));
        await prisma.paymentEvent.deleteMany({ where: { orderId: { in: createdOrderIds } } });
        await prisma.assignment.deleteMany({ where: { orderId: { in: createdOrderIds } } });
        await prisma.dispatchOffer.deleteMany({ where: { orderId: { in: createdOrderIds } } });
        await prisma.idempotencyRecord.deleteMany({ where: { orderId: { in: createdOrderIds } } });
        await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } });
      }
      const [rUsers, restUsers, cUsers] = await Promise.all([
        prisma.rider.findMany({ where: { id: { in: riderIds } }, select: { userId: true } }),
        prisma.restaurant.findMany({
          where: { id: { in: actors.restaurants.map((r) => r.id) } },
          select: { userId: true },
        }),
        prisma.customer.findMany({
          where: { id: { in: actors.customers.map((c) => c.id) } },
          select: { userId: true },
        }),
      ]);
      const userIds = [
        ...rUsers.map((r) => r.userId),
        ...restUsers.map((r) => r.userId),
        ...cUsers.map((c) => c.userId),
      ];
      if (userIds.length > 0) {
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      }
    }

    await closeAllTrackingStreams();
    await defaultTrackingBus.close();
    if (embeddedServer) {
      await new Promise<void>((resolve) => embeddedServer!.close(() => resolve()));
    }
    await disconnectRedisClient();
    await prisma.$disconnect();
  }
}

runSimulation().catch((err) => {
  console.error('Simulation failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
