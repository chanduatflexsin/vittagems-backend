import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { ForbiddenError, UnauthorizedError } from '../utils/errors';

export type Role = 'ADMIN' | 'DAO' | 'CLIENT';

export interface Session {
  role: Role;
  address: string;
  /** DAO member id (role DAO) or client id (role CLIENT) */
  subjectId?: string;
}

export const SESSION_TTL_SECONDS = 8 * 3600;

export function signSession(session: Session): string {
  return jwt.sign(session, env.JWT_SECRET, { expiresIn: SESSION_TTL_SECONDS, issuer: 'vittagems-api' });
}

/** Wallet-login tokens are JWTs; API keys never contain dots, so this tells them apart. */
export const looksLikeJwt = (token: string) => token.split('.').length === 3;

export function verifySession(token: string): Session {
  try {
    const p = jwt.verify(token, env.JWT_SECRET, { issuer: 'vittagems-api' }) as Session;
    if (!p.role || !p.address) throw new Error('bad claims');
    return { role: p.role, address: p.address, subjectId: p.subjectId };
  } catch {
    throw new UnauthorizedError('Invalid or expired session. Sign in again with your wallet.', 'SESSION_INVALID');
  }
}

export function bearer(req: Request): string | null {
  const h = req.header('Authorization');
  return h && h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

/** Require a wallet-login session of the given role. */
export const requireRole = (role: Role) => (req: Request, _res: Response, next: NextFunction) => {
  try {
    const token = bearer(req);
    if (!token || !looksLikeJwt(token)) throw new UnauthorizedError('Sign in with your wallet first', 'SESSION_REQUIRED');
    const session = verifySession(token);
    if (session.role !== role) throw new ForbiddenError(`This endpoint requires the ${role} role`, 'WRONG_ROLE');
    (req as any).session = session;
    next();
  } catch (e) {
    next(e);
  }
};
