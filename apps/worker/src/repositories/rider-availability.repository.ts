import { prisma } from '../db/prisma';

/**
 * Atomically marks all online riders whose lastLocationAt is missing or older
 * than cutoff as offline. Returns the exact IDs transitioned by this call so
 * Redis cleanup never evicts a rider who just sent a fresh ping concurrently.
 */
export async function markStaleRidersOfflineInDb(cutoff: Date): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE "riders"
    SET "is_online" = false
    WHERE "is_online" = true
      AND ("last_location_at" IS NULL OR "last_location_at" < ${cutoff})
    RETURNING "id"
  `;
  return rows.map((row) => row.id);
}
