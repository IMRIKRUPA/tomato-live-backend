import { createApp } from '../apps/api/src/app';

/**
 * Vercel serverless entrypoint for the Express API.
 * Note: Long-running BullMQ workers MUST NOT run here; deploy apps/worker separately on Render.
 * Long-lived SSE streams (/api/orders/:id/track) are subject to Vercel execution timeouts;
 * clients should reconnect using Last-Event-ID.
 */
const app = createApp();

export default app;
