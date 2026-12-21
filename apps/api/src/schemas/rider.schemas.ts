import { z } from 'zod';

const MAX_FUTURE_SKEW_MS = 60_000;

export const riderIdParamSchema = z.object({
  id: z.string().uuid('Rider id must be a valid UUID'),
});

export const riderOfferParamsSchema = z.object({
  id: z.string().uuid('Rider id must be a valid UUID'),
  offerId: z.string().uuid('Offer id must be a valid UUID'),
});

export const updateRiderLocationSchema = z.object({
  latitude: z
    .number()
    .finite('Latitude must be a finite number')
    .min(-90, 'Latitude must be >= -90')
    .max(90, 'Latitude must be <= 90'),
  longitude: z
    .number()
    .finite('Longitude must be a finite number')
    .min(-180, 'Longitude must be >= -180')
    .max(180, 'Longitude must be <= 180'),
  timestamp: z
    .string()
    .datetime({ offset: true, message: 'timestamp must be a valid ISO-8601 datetime string' })
    .refine(
      (value) => new Date(value).getTime() <= Date.now() + MAX_FUTURE_SKEW_MS,
      'timestamp cannot be more than 60 seconds in the future',
    )
    .optional(),
});

export type UpdateRiderLocationInput = z.infer<typeof updateRiderLocationSchema>;
