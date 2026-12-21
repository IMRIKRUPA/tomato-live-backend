import { z } from 'zod';

const baseRegisterFields = {
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
  email: z.string().trim().email('Must be a valid email address').toLowerCase(),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
};

const customerRegisterSchema = z.object({
  ...baseRegisterFields,
  role: z.literal('CUSTOMER'),
});

const restaurantRegisterSchema = z.object({
  ...baseRegisterFields,
  role: z.literal('RESTAURANT'),
  restaurantName: z
    .string()
    .trim()
    .min(2, 'Restaurant name must be at least 2 characters')
    .max(160),
  latitude: z.number().finite().min(-90).max(90),
  longitude: z.number().finite().min(-180).max(180),
});

const riderRegisterSchema = z.object({
  ...baseRegisterFields,
  role: z.literal('RIDER'),
  capacity: z.number().int().min(1).max(10).optional().default(2),
});

// ADMIN is intentionally excluded from public self-registration.
export const registerSchema = z.discriminatedUnion('role', [
  customerRegisterSchema,
  restaurantRegisterSchema,
  riderRegisterSchema,
]);

export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().trim().email('Must be a valid email address').toLowerCase(),
  password: z.string().min(1, 'Password is required').max(128),
});

export type LoginInput = z.infer<typeof loginSchema>;

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;
