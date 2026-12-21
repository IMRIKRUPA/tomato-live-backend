import { Request, Response } from 'express';

export function getHealth(_req: Request, res: Response): void {
  res.status(200).json({
    success: true,
    service: 'tomato-live-api',
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
}
