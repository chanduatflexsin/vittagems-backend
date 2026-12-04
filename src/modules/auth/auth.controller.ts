import { Request, Response, NextFunction } from 'express';
import { AuthService } from './auth.service';
import { sendSuccess } from '../../utils/apiResponse';

export class AuthController {
  static async nonce(req: Request, res: Response, next: NextFunction) {
    try { sendSuccess(res, AuthService.issueNonce(req.body?.address)); } catch (e) { next(e); }
  }

  static async login(req: Request, res: Response, next: NextFunction) {
    try {
      const { address, signature, role } = req.body || {};
      sendSuccess(res, await AuthService.login(address, signature, role));
    } catch (e) { next(e); }
  }

  static async onboardingRegister(req: Request, res: Response, next: NextFunction) {
    try {
      const { name, address, signature } = req.body || {};
      sendSuccess(res, await AuthService.registerClient(name, address, signature), 201);
    } catch (e) { next(e); }
  }

  static async onboardingStatus(req: Request, res: Response, next: NextFunction) {
    try { sendSuccess(res, await AuthService.onboardingStatus(req.params.address as string)); } catch (e) { next(e); }
  }
}
