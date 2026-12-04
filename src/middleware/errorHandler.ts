import { Request, Response, NextFunction } from 'express';
import { AppError } from '../utils/errors';
import { logger } from '../utils/logger';
import { sendError } from '../utils/apiResponse';
import { ZodError } from 'zod';
import { isRpcBusy } from '../blockchain/chain';
import { env } from '../config/env';

export const errorHandler = (
  err: Error,
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (err instanceof AppError) {
    logger.error(`${err.code}: ${err.message}`);
    return sendError(res, err.message, err.code, err.statusCode);
  }

  if (err instanceof ZodError) {
    const message = err.issues.map((e: any) => `${e.path.join('.')}: ${e.message}`).join(', ');
    logger.warn(`Validation Error: ${message}`);
    return sendError(res, `Validation failed: ${message}`, 'VALIDATION_ERROR', 400);
  }

  if ((err as any).type === 'entity.too.large' || (err as any).status === 413) {
    return sendError(res, `The uploaded file is larger than the ${env.PROOF_MAX_MB} MB limit`, 'FILE_TOO_LARGE', 413);
  }

  if (isRpcBusy(err)) {
    logger.warn(`RPC busy: ${String(err.message).slice(0, 160)}`);
    return sendError(res, 'The blockchain RPC is rate-limited right now. Please retry in a few seconds (or use a dedicated RPC_URL).', 'RPC_BUSY', 503);
  }

  // Handle unexpected errors
  logger.error(`Unexpected Error: ${err.message}`, { stack: err.stack });
  return sendError(res, 'Internal server error', 'INTERNAL_ERROR', 500);
};
