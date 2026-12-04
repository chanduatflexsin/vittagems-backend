import { PrismaClient } from '@prisma/client';
import { ValidationError, NotFoundError, ConflictError } from '../../utils/errors';
import { transactionQueue } from '../../workers/transaction.worker';
import { env } from '../../config/env';
import { DaoService } from '../dao/dao.service';
import { WalletService } from '../wallets/wallet.service';
import { DocumentService } from '../documents/document.service';
import { blockchainService } from '../../blockchain/BlockchainService';

const prisma = new PrismaClient();

interface MintRequest {
  clientId: string;
  idempotencyKey: string;
  amount: string;
  referenceId: string;
  toAddress: string;
  corridor?: string;
}

export class MintService {
  /**
   * POST /mint: queue VittaGemsSettlement.submitDepositProposal for a recorded deposit.
   * The settlement enters PENDING_MINT_APPROVAL on-chain; tokens are minted by the
   * contract only when daoQuorum DAO members approve (see DaoService.castVote).
   */
  static async processMintRequest(data: MintRequest) {
    const { clientId, idempotencyKey, referenceId, toAddress, corridor } = data;

    const deposit = await prisma.deposit.findUnique({ where: { referenceId } });
    if (!deposit || deposit.clientId !== clientId) {
      throw new NotFoundError(`Deposit reference ${referenceId} not found`);
    }
    if (deposit.status !== 'PENDING_VERIFICATION') {
      throw new ConflictError(`Cannot submit for minting: deposit is ${deposit.status}`);
    }
    if (!deposit.bankReference) {
      throw new ValidationError('The deposit has no bank reference (UTR)');
    }

    // A previous attempt may have reached the chain even though it was recorded as failed
    // (RPC timeout). Never submit the same reference twice: adopt the existing proposal instead.
    const earlier = await DaoService.latestForDeposit(deposit.id);
    if (earlier && (await blockchainService.getDepositProposal(deposit.referenceId)).exists) {
      await DaoService.recoverSubmission(earlier.id).catch(() => false);
      throw new ConflictError(`Deposit ${referenceId} is already on-chain; its DAO proposal has been restored. Refresh to see it.`);
    }

    // The partner must be whitelisted here AND approved + KYC-verified on-chain.
    await WalletService.assertEligible(toAddress, 'destination');

    // Real off-chain evidence: the SHA-256 of the uploaded proof is the on-chain proofHash.
    const docs = await DocumentService.listForDeposit(deposit.id);
    const proofHash = DocumentService.computeProofHash(docs, 'bank proof');

    const existing = await prisma.transaction.findFirst({
      where: { depositId: deposit.id, type: 'MINT', status: { in: ['PENDING', 'SUBMITTED', 'AWAITING_APPROVAL', 'CONFIRMED'] } },
    });
    if (existing) {
      throw new ConflictError(`A mint is already in progress for deposit ${referenceId}`);
    }

    await prisma.deposit.update({ where: { id: deposit.id }, data: { proofHash } });

    const proposal = await DaoService.createDepositProposal({
      clientId,
      depositId: deposit.id,
      referenceId: deposit.referenceId,
      amount: deposit.amount,
      partnerAddress: toAddress,
      bankReference: deposit.bankReference,
      proofHash,
    });

    const transaction = await prisma.transaction.create({
      data: {
        clientId,
        type: 'MINT',
        idempotencyKey,
        depositId: deposit.id,
        amount: deposit.amount, // strictly the recorded deposit amount
        toAddress,
        corridor: corridor || null,
        referenceId: deposit.referenceId,
        proposalId: proposal.id,
        status: 'PENDING',
      },
    });

    await transactionQueue.add('process-mint', {
      transactionId: transaction.id,
      proposalId: proposal.id,
      toAddress,
      amount: deposit.amount.toString(),
      referenceId: deposit.referenceId,
      bankReference: deposit.bankReference,
      proofHash,
      corridor: corridor || env.DEFAULT_CORRIDOR,
    });

    return {
      transactionId: transaction.id,
      proposalId: proposal.id,
      status: transaction.status,
      proofHash,
      verification: DaoService.verificationSummary(proposal),
      message:
        'Deposit queued for on-chain submission. Tokens are minted only after the DAO approves the proposal on-chain.',
    };
  }

  static async getMintStatus(transactionId: string, clientId: string) {
    const tx = await prisma.transaction.findUnique({ where: { id: transactionId } });

    if (!tx || tx.clientId !== clientId) {
      throw new NotFoundError('Mint transaction not found');
    }

    const proposal = tx.proposalId
      ? await prisma.proposal.findUnique({ where: { id: tx.proposalId } })
      : tx.depositId
        ? await DaoService.latestForDeposit(tx.depositId)
        : null;

    return {
      transactionId: tx.id,
      status: tx.status,
      blockchainTxHash: tx.blockchainTxHash,
      failureReason: tx.failureReason,
      verification: DaoService.verificationSummary(proposal),
    };
  }
}
