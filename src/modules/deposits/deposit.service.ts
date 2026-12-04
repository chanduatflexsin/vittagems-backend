import { PrismaClient } from '@prisma/client';
import { ConflictError, ValidationError } from '../../utils/errors';

const prisma = new PrismaClient();

interface DepositData {
  clientId: string;
  amount: string;
  currency: string;
  referenceId: string;
  bankReference?: string;
  proof?: { bankReference?: string };
}

export class DepositService {
  /**
   * Records an incoming fiat deposit with its real bank reference (UTR).
   *
   * Nothing is trusted or minted here. The client then uploads the bank proof
   * (POST /deposits/:id/documents) and calls POST /mint, which submits the deposit
   * to VittaGemsSettlement as a DAO proposal; tokens exist only after on-chain
   * DAO quorum.
   */
  static async registerDeposit(data: DepositData) {
    const { clientId, amount, currency, referenceId } = data;
    const bankReference = (data.bankReference ?? data.proof?.bankReference)?.trim();

    if (!referenceId?.trim()) throw new ValidationError('referenceId is required');
    if (!bankReference) {
      throw new ValidationError(
        'bankReference (the bank transfer reference / UTR) is required: DAO members verify the deposit against it.',
      );
    }
    if (!(Number(amount) > 0)) throw new ValidationError('amount must be a positive number');

    const existing = await prisma.deposit.findUnique({ where: { referenceId } });
    if (existing) {
      throw new ConflictError(`Deposit with reference ${referenceId} already exists`);
    }

    const deposit = await prisma.deposit.create({
      data: {
        clientId,
        amount,
        currency: currency || 'USD',
        referenceId,
        bankReference,
        status: 'PENDING_VERIFICATION',
      },
    });

    return {
      depositId: deposit.id,
      referenceId: deposit.referenceId,
      bankReference,
      status: deposit.status,
      message:
        'Deposit recorded. Upload the bank proof with POST /deposits/{id}/documents, then call POST /mint to submit it for DAO verification.',
    };
  }
}
