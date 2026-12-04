import { Request, Response, NextFunction } from 'express';
import { DaoService } from './dao.service';
import { sendSuccess } from '../../utils/apiResponse';
import { bearer, looksLikeJwt, verifySession } from '../../middleware/session';
import { ForbiddenError } from '../../utils/errors';

/**
 * DAO endpoints accept a wallet-login session (Authorization: Bearer <jwt>, role DAO) or,
 * for scripts, a legacy member token in X-DAO-Token.
 */
export const authenticateDaoMember = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const token = bearer(req);
    if (token && looksLikeJwt(token)) {
      const session = verifySession(token);
      if (session.role !== 'DAO') throw new ForbiddenError('This endpoint requires the DAO role', 'WRONG_ROLE');
      (req as any).daoMember = await DaoService.memberById(session.subjectId);
    } else {
      (req as any).daoMember = await DaoService.authenticate(req.header('X-DAO-Token'));
    }
    next();
  } catch (error) {
    next(error);
  }
};

export class DaoController {
  static async config(_req: Request, res: Response, next: NextFunction) {
    try {
      sendSuccess(res, await DaoService.config());
    } catch (error) {
      next(error);
    }
  }

  static async me(req: Request, res: Response, next: NextFunction) {
    try {
      const m = (req as any).daoMember;
      sendSuccess(res, { memberId: m.id, name: m.name, isActive: m.isActive });
    } catch (error) {
      next(error);
    }
  }

  static async deactivateSelf(req: Request, res: Response, next: NextFunction) {
    try {
      sendSuccess(res, await DaoService.deactivateMember((req as any).daoMember.id));
    } catch (error) {
      next(error);
    }
  }

  static async listProposals(req: Request, res: Response, next: NextFunction) {
    try {
      const { state, type } = req.query as { state?: string; type?: string };
      sendSuccess(res, await DaoService.listProposals((req as any).daoMember.id, { state, type }));
    } catch (error) {
      next(error);
    }
  }

  static async getProposal(req: Request, res: Response, next: NextFunction) {
    try {
      sendSuccess(res, await DaoService.getProposal(req.params.id as string, (req as any).daoMember.id));
    } catch (error) {
      next(error);
    }
  }

  static async vote(req: Request, res: Response, next: NextFunction) {
    try {
      const { decision, comment } = req.body || {};
      sendSuccess(res, await DaoService.castVote(req.params.id as string, (req as any).daoMember, decision, comment));
    } catch (error) {
      next(error);
    }
  }

  /** The member sent voteOnDeposit / voteOnWithdrawal from their own wallet; verify and sync it. */
  static async confirmVote(req: Request, res: Response, next: NextFunction) {
    try {
      sendSuccess(res, await DaoService.confirmVote(req.params.id as string, (req as any).daoMember, req.body?.txHash));
    } catch (error) {
      next(error);
    }
  }

  static async extend(req: Request, res: Response, next: NextFunction) {
    try {
      const member = (req as any).daoMember;
      await DaoService.extend(req.params.id as string, { actor: member.name, reason: req.body?.reason });
      sendSuccess(res, await DaoService.getProposal(req.params.id as string, member.id));
    } catch (error) {
      next(error);
    }
  }
}
