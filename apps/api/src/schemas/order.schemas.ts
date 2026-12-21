import { z } from 'zod';
import { ORDER_STATUSES } from '@tomato-live/shared';

export const uuidParamSchema = z.object({
  id: z.string().uuid('Must be a valid UUID'),
});

export const orderItemInputSchema = z.object({
  menuItemId: z.string().uuid('menuItemId must be a valid UUID'),
  quantity: z
    .number()
    .int('Quantity must be a whole number')
    .min(1, 'Quantity must be at least 1')
    .max(50, 'Quantity cannot exceed 50 per item'),
});

// Note: Client-supplied prices/totals are intentionally ignored (stripped by Zod)
// and always computed server-side from database menu_items.
export const createOrderSchema = z.object({
  restaurantId: z.string().uuid('restaurantId must be a valid UUID'),
  deliveryLatitude: z.number().finite().min(-90).max(90),
  deliveryLongitude: z.number().finite().min(-180).max(180),
  items: z
    .array(orderItemInputSchema)
    .min(1, 'Order must contain at least one item')
    .max(50, 'Order cannot contain more than 50 line items'),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
