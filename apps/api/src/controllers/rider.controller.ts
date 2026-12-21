import { NextFunction, Request, Response } from 'express';
import { UpdateRiderLocationInput } from '../schemas/rider.schemas';
import { acceptRiderOffer, getRiderOffers } from '../services/offer.service';
import { ingestRiderLocation } from '../services/rider.service';

export async function updateRiderLocationController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await ingestRiderLocation(
      req.params.id,
      req.body as UpdateRiderLocationInput,
    );
    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}

export async function getRiderOffersController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await getRiderOffers(req.params.id);
    // Exact contract required by assessment: { "offers": [{ "offer_id": "...", "order_id": "..." }] }
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
}

export async function acceptRiderOfferController(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await acceptRiderOffer(req.params.id, req.params.offerId);
    res.status(200).json({
      success: true,
      data: result,
    });
  } catch (err) {
    next(err);
  }
}
