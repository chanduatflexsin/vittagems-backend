import { PrismaClient } from "@prisma/client";
import { AppError, ValidationError, NotFoundError, ForbiddenError, ConflictError } from "../../utils/errors";
import { transactionQueue } from "../../workers/transaction.worker";
import { DaoService } from "../dao/dao.service";
import { WalletService } from "../wallets/wallet.service";
import { DocumentService } from "../documents/document.service";
import { blockchainService } from "../../blockchain/BlockchainService";

// Withdrawal states during which the settlement is committed and must not be withdrawn again.
const ACTIVE_STATES = ["LOCK_PENDING", "LOCKED", "PAYOUT_SUBMITTED"];

const prisma = new PrismaClient();

interface WithdrawalRequest {
  clientId: string;
  idempotencyKey: string;
  amount: string;
  bankDetails: any;
  fromAddress: string;
  referenceId: string;
  windowMinutes?: number;
}

export class WithdrawalService {
  /**
   * POST /withdrawals: queue VittaGemsSettlement.requestWithdrawal, which locks the
   * settlement on-chain (ON_HOLD, HoldPlaced + WithdrawalRequested). The settlement is then
   * burned only if DAO members verify the payout, or released back if they reject it or
   * the window expires.
   */
  static async createWithdrawalRequest(data: WithdrawalRequest) {
    const { clientId, idempotencyKey, amount, bankDetails, fromAddress, referenceId, windowMinutes } = data;

    if (!referenceId) {
      throw new ValidationError("referenceId (the settlement to withdraw) is required");
    }

    // Whitelisted here AND approved + KYC-verified on-chain, before anything is submitted.
    await WalletService.assertEligible(fromAddress, "source");

    const account = await prisma.blockchainAccount.findFirst({
      where: { address: fromAddress, clientId, isActive: true },
    });
    if (!account) {
      throw new ForbiddenError(`Client is not authorized to withdraw from address ${fromAddress}`);
    }

    const existingWithdrawal = await prisma.withdrawal.findUnique({ where: { idempotencyKey } });
    if (existingWithdrawal) {
      return {
        withdrawalId: existingWithdrawal.id,
        status: existingWithdrawal.status,
        message: "Returning existing withdrawal request",
      };
    }

    // Read the real settlement: it must be MINTED/TRANSFERRED, owned by the wallet, for the full amount.
    const settlement = await blockchainService.getSettlement(referenceId);
    if (!settlement.exists) throw new NotFoundError(`Settlement ${referenceId} does not exist on-chain`);
    if (settlement.status !== "MINTED" && settlement.status !== "TRANSFERRED") {
      throw new ConflictError(`Settlement ${referenceId} is ${settlement.status} and cannot be withdrawn`);
    }
    if (settlement.partner.toLowerCase() !== fromAddress.toLowerCase()) {
      throw new ForbiddenError(`Settlement ${referenceId} is held by ${settlement.partner}, not by ${fromAddress}`);
    }
    if (settlement.amount !== blockchainService.toUnits(String(amount))) {
      throw new ValidationError(
        `amount must equal the settlement amount (${blockchainService.fromUnits(settlement.amount)}); the contract locks whole settlements`,
      );
    }

    const inFlight = await prisma.withdrawal.findFirst({ where: { referenceId, status: { in: ACTIVE_STATES } } });
    if (inFlight) {
      throw new ConflictError(`A withdrawal for settlement ${referenceId} is already in progress`);
    }

    // 0 = use the contract's default withdrawalVotingWindow; otherwise 60s..24h (contract bound).
    const windowSeconds = windowMinutes ? Math.min(Math.max(Math.round(windowMinutes * 60), 60), 24 * 3600) : 0;

    const withdrawal = await prisma.withdrawal.create({
      data: { clientId, idempotencyKey, amount, bankDetails, referenceId, fromAddress, status: "LOCK_PENDING" },
    });

    const proposal = await DaoService.createWithdrawalProposal({
      clientId,
      withdrawalId: withdrawal.id,
      referenceId,
      amount,
      providerAddress: fromAddress,
    });

    // The burn is performed by the contract on DAO approval; this row tracks it.
    await prisma.transaction.create({
      data: {
        clientId, type: "BURN", referenceId, withdrawalId: withdrawal.id, proposalId: proposal.id,
        amount, fromAddress, status: "AWAITING_APPROVAL",
      },
    });

    const lockTx = await prisma.transaction.create({
      data: {
        clientId, type: "LOCK", referenceId, withdrawalId: withdrawal.id, proposalId: proposal.id,
        amount, fromAddress, status: "PENDING",
      },
    });
    await transactionQueue.add("process-lock", {
      transactionId: lockTx.id,
      proposalId: proposal.id,
      referenceId,
      windowSeconds,
    });

    return {
      withdrawalId: withdrawal.id,
      proposalId: proposal.id,
      status: withdrawal.status,
      verification: DaoService.verificationSummary(proposal),
      message:
        "Withdrawal requested. The settlement is being locked on-chain. Pay the customer, upload the payout proof and submit it for DAO verification.",
    };
  }

  static async getWithdrawalStatus(withdrawalId: string, clientId: string) {
    const withdrawal = await prisma.withdrawal.findUnique({
      where: { id: withdrawalId },
      include: { Transactions: true },
    });
    if (!withdrawal || withdrawal.clientId !== clientId) {
      throw new NotFoundError("Withdrawal not found");
    }

    const burnTx = withdrawal.Transactions.find((tx) => tx.type === "BURN");
    const lockTx = withdrawal.Transactions.find((tx) => tx.type === "LOCK");
    const proposal = await DaoService.latestForWithdrawal(withdrawal.id);

    return {
      withdrawalId: withdrawal.id,
      status: withdrawal.status,
      referenceId: withdrawal.referenceId,
      burnTransactionStatus: burnTx?.status,
      blockchainTxHash: burnTx?.blockchainTxHash ?? null,
      lockTxHash: proposal?.lockTxHash ?? lockTx?.blockchainTxHash ?? null,
      payoutProofTxHash: proposal?.proofTxHash ?? null,
      payoutProofHash: withdrawal.payoutProofHash,
      releaseTxHash: proposal?.releaseTxHash ?? null,
      fundsReleased: withdrawal.status === "RELEASED",
      failureReason:
        (lockTx?.status === "FAILED" && lockTx.failureReason) ||
        (burnTx?.status === "FAILED" && withdrawal.status === "FAILED" && burnTx.failureReason) ||
        proposal?.failureReason ||
        null,
      verification: DaoService.verificationSummary(proposal),
      message: proposal?.resolutionMessage ?? null,
    };
  }

  /**
   * The client reports the payout it made. Its documents' SHA-256 becomes payoutProofHash and
   * is written on-chain with the payout UTR via submitWithdrawalPayoutProof; DAO members
   * cannot vote until this is on-chain.
   */
  static async submitPayoutProof(
    withdrawalId: string,
    clientId: string,
    proof: { payoutReference?: string; notes?: string },
  ) {
    const payoutReference = proof.payoutReference?.trim();
    if (!payoutReference) {
      throw new ValidationError("payoutReference (the bank reference / UTR of the payout) is required");
    }

    const withdrawal = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
    if (!withdrawal || withdrawal.clientId !== clientId) throw new NotFoundError("Withdrawal not found");
    if (withdrawal.status === "LOCK_PENDING") {
      throw new ConflictError("The settlement is still being locked on-chain. Submit the payout proof once the lock confirms.");
    }
    if (withdrawal.status !== "LOCKED") {
      throw new ConflictError(`Cannot submit a payout proof while the withdrawal is ${withdrawal.status}`);
    }

    const proposal = await DaoService.latestForWithdrawal(withdrawal.id);
    if (!proposal || proposal.state !== "PENDING" || !withdrawal.referenceId) {
      throw new ConflictError("This withdrawal is no longer awaiting verification");
    }

    const docs = await DocumentService.listForWithdrawal(withdrawal.id);
    const payoutProofHash = DocumentService.computeProofHash(docs, "payout proof");

    let result;
    try {
      result = await blockchainService.submitWithdrawalPayoutProof(withdrawal.referenceId, payoutReference, payoutProofHash);
    } catch (error) {
      if (error instanceof AppError && /expired/i.test(error.message)) {
        await DaoService.sync(proposal.id).catch(() => undefined);
        throw new ConflictError(`The withdrawal window has expired: ${error.message}`);
      }
      throw error;
    }

    const notes = proof.notes?.trim();
    await prisma.proposal.update({
      where: { id: proposal.id },
      data: {
        payoutReference,
        payoutProofHash,
        proofNotes: notes || null,
        payoutSubmittedAt: new Date(),
        proofTxHash: result.txHash,
      },
    });
    await prisma.withdrawal.update({
      where: { id: withdrawal.id },
      data: { status: "PAYOUT_SUBMITTED", payoutReference, payoutProofHash },
    });
    await DaoService.addEvent(
      proposal.id,
      "PAYOUT_PROOF",
      `Payout proof submitted on-chain (UTR ${payoutReference}, proof ${payoutProofHash}, tx ${result.txHash})${notes ? ` (${notes})` : ""}. Ready for DAO verification.`,
      "client",
    );

    return this.getWithdrawalStatus(withdrawal.id, clientId);
  }

  /** The client flags a bank delay: extendWithdrawalWindow on-chain (limited by the contract). */
  static async requestExtension(withdrawalId: string, clientId: string, reason?: string) {
    const withdrawal = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
    if (!withdrawal || withdrawal.clientId !== clientId) throw new NotFoundError("Withdrawal not found");

    const proposal = await DaoService.latestForWithdrawal(withdrawal.id);
    if (!proposal) throw new NotFoundError("No verification is open for this withdrawal");

    await DaoService.extend(proposal.id, { actor: "client", reason: reason ?? "", clientId });
    return this.getWithdrawalStatus(withdrawal.id, clientId);
  }
}
