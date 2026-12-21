import { z } from 'zod';

// Unknown client fields (e.g. customer_id, rider_id, user_id, role) are stripped by Zod
// so caller input can never override JWT-derived identity.
export const askSupportSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3, 'Question must be at least 3 characters')
    .max(1000, 'Question must be at most 1000 characters'),
  order_id: z.string().uuid('order_id must be a valid UUID').optional(),
});

export type AskSupportInput = z.infer<typeof askSupportSchema>;

export const supportToolParamsSchema = z.object({
  orderId: z.string().uuid('orderId must be a valid UUID').optional(),
});

export type SupportToolParams = z.infer<typeof supportToolParamsSchema>;
