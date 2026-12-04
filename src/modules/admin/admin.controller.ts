import { Request, Response, NextFunction } from 'express';
import { AdminService } from './admin.service';
import { sendSuccess } from '../../utils/apiResponse';

export class AdminController {
  static async system(_req: Request, res: Response, next: NextFunction) {
    try { sendSuccess(res, await AdminService.system()); } catch (e) { next(e); }
  }
  static async listDaoMembers(_req: Request, res: Response, next: NextFunction) {
    try { sendSuccess(res, await AdminService.listDaoMembers()); } catch (e) { next(e); }
  }
  static async addDaoMember(req: Request, res: Response, next: NextFunction) {
    try { sendSuccess(res, await AdminService.addDaoMember(req.body?.name, req.body?.walletAddress), 201); } catch (e) { next(e); }
  }
  static async removeDaoMember(req: Request, res: Response, next: NextFunction) {
    try { sendSuccess(res, await AdminService.removeDaoMember(req.params.id as string)); } catch (e) { next(e); }
  }
}
