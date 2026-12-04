import { PrismaClient } from '@prisma/client';
import { ValidationError, NotFoundError, ForbiddenError, ConflictError } from '../../utils/errors';
import { transactionQueue } from '../../workers/transaction.worker';
import { WalletService } from '../wallets/wallet.service';
import { blockchainService } from '../../blockchain/BlockchainService';

const prisma = new PrismaClient();

interface TransferRequest {
  clientId: string;
  idempotencyKey: string;
  amount: string;
  fromAddress: string;
  toAddress: string;
  referenceId: string;
}

export class TransferService {
  static async processTransferRequest(data: TransferRequest) {
    const { clientId, idempotencyKey, amount, fromAddress, toAddress, referenceId } = data;

    // On-chain transfers are keyed by the settlement referenceId (the contract moves a
    // whole MINTED settlement to the new partner).
    if (!referenceId) {
      throw new ValidationError('referenceId (the settlement to transfer) is required');
    }

    // Both partners: whitelisted here AND approved + KYC-verified (+ not frozen) on-chain.
    await WalletService.assertEligible(fromAddress, 'sending');
    await WalletService.assertEligible(toAddress, 'receiving');

    const account = await prisma.blockchainAccount.findFirst({
      where: { address: fromAddress, clientId, isActive: true },
    });
    if (!account) {
      throw new ForbiddenError(`Client is not authorized to transfer from address ${fromAddress}`);
    }

    // The settlement must really be MINTED, owned by fromAddress, for exactly this amount.
    const settlement = await blockchainService.getSettlement(referenceId);
    if (!settlement.exists) throw new NotFoundError(`Settlement ${referenceId} does not exist on-chain`);
    if (settlement.status !== 'MINTED') {
      throw new ConflictError(`Settlement ${referenceId} is ${settlement.status}; only MINTED settlements can be transferred`);
    }
    if (settlement.partner.toLowerCase() !== fromAddress.toLowerCase()) {
      throw new ForbiddenError(`Settlement ${referenceId} is held by ${settlement.partner}, not ${fromAddress}`);
    }
    if (settlement.amount !== blockchainService.toUnits(String(amount))) {
      throw new ValidationError(
        `amount must equal the settlement amount (${blockchainService.fromUnits(settlement.amount)}); the contract transfers whole settlements`,
      );
    }

    const transaction = await prisma.transaction.create({
      data: {
        clientId,
        type: 'TRANSFER',
        referenceId,
        idempotencyKey,
        amount,
        fromAddress,
        toAddress,
        status: 'PENDING',
      },
    });

    await transactionQueue.add('process-transfer', {
      transactionId: transaction.id,
      toAddress,
      amount,
      referenceId,
    });

    return {
      transactionId: transaction.id,
      status: transaction.status,
      message: 'Transfer accepted and queued for on-chain execution',
    };
  }

  static async getTransferStatus(transactionId: string, clientId: string) {
    const tx = await prisma.transaction.findUnique({ where: { id: transactionId } });

    if (!tx || tx.clientId !== clientId || tx.type !== 'TRANSFER') {
      throw new NotFoundError('Transfer transaction not found');
    }

    return {
      transactionId: tx.id,
      status: tx.status,
      blockchainTxHash: tx.blockchainTxHash,
      failureReason: tx.failureReason,
    };
  }
}
