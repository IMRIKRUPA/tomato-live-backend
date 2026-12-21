import { z } from 'zod';
import { DEFAULT_CONFIG } from './constants';

export const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    return value.trim().toLowerCase() === 'true';
  });

export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().max(65535).default(DEFAULT_CONFIG.PORT),
  DATABASE_URL: z.string().optional().default(''),
  REDIS_URL: z.string().optional().default(''),
  JWT_SECRET: z.string().optional().default(''),
  JWT_EXPIRES_IN: z.string().default('1d'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().optional().default('gemini-2.5-flash'),
  WEBHOOK_SECRET: z.string().optional().default(''),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_CONFIG.WEBHOOK_TOLERANCE_SECONDS),
  ENABLE_EVAL_ENDPOINTS: booleanFromEnv.default(false),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(DEFAULT_CONFIG.DISPATCH_RADIUS_KM),
  OFFER_TIMEOUT_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_CONFIG.OFFER_TIMEOUT_SECONDS),
  RIDER_OFFLINE_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_CONFIG.RIDER_OFFLINE_SECONDS),
  AVERAGE_RIDER_SPEED_KMH: z.coerce
    .number()
    .positive()
    .default(DEFAULT_CONFIG.AVERAGE_RIDER_SPEED_KMH),
  SSE_HEARTBEAT_SECONDS: z.coerce.number().int().positive().default(15),
  CORS_ORIGIN: z.string().optional().default(''),
});

export type BaseEnv = z.infer<typeof baseEnvSchema>;

export function parseBaseEnv(source: NodeJS.ProcessEnv = process.env): BaseEnv {
  const parsed = baseEnvSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}
