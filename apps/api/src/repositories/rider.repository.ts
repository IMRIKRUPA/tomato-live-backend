import { prisma } from '../db/prisma';

export interface UpdatedRiderAvailability {
  id: string;
  isOnline: boolean;
  lastLocationAt: Date | null;
}

export async function findRiderById(riderId: string) {
  return prisma.rider.findUnique({
    where: { id: riderId },
    select: {
      id: true,
      isOnline: true,
      lastLocationAt: true,
    },
  });
}

/**
 * Inserts a RiderLocation history row and atomically advances lastLocationAt
 * without allowing older out-of-order pings to move lastLocationAt backwards.
 */
export async function recordRiderLocationAtomic(params: {
  riderId: string;
  latitude: number;
  longitude: number;
  recordedAt: Date;
  markOnline: boolean;
}): Promise<{ locationId: string; rider: UpdatedRiderAvailability }> {
  return prisma.$transaction(async (tx) => {
    const location = await tx.riderLocation.create({
      data: {
        riderId: params.riderId,
        latitude: params.latitude,
        longitude: params.longitude,
        recordedAt: params.recordedAt,
      },
      select: { id: true },
    });

    const rows = await tx.$queryRaw<UpdatedRiderAvailability[]>`
      UPDATE "riders"
      SET
        "last_location_at" = GREATEST(COALESCE("last_location_at", ${params.recordedAt}), ${params.recordedAt}),
        "is_online" = CASE WHEN ${params.markOnline} THEN true ELSE "is_online" END
      WHERE "id" = ${params.riderId}
      RETURNING "id", "is_online" AS "isOnline", "last_location_at" AS "lastLocationAt"
    `;

    return {
      locationId: location.id,
      rider: rows[0],
    };
  });
}

export async function findActiveOrderIdsForRider(riderId: string): Promise<string[]> {
  const orders = await prisma.order.findMany({
    where: {
      assignedRiderId: riderId,
      status: { in: ['READY', 'AWAITING_DISPATCH', 'PICKED_UP'] },
    },
    select: { id: true },
  });
  return orders.map((order) => order.id);
}
