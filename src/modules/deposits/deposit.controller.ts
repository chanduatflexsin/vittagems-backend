import { Request, Response, NextFunction } from 'express';
import { DepositService } from './deposit.service';
import { sendSuccess } from '../../utils/apiResponse';

export class DepositController {
  static async registerDeposit(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = (req as any).client.id;
      const { amount, currency, referenceId, bankReference, proof } = req.body;
      
      const result = await DepositService.registerDeposit({
        clientId,
        amount,
        currency,
        referenceId,
        bankReference,
        proof,
      });

      sendSuccess(res, result, 201);
    } catch (error) {
      next(error);
    }
  }
}
