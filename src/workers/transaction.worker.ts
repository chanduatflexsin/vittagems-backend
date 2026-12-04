import { Queue, Worker, Job } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { blockchainService } from "../blockchain/BlockchainService";
import { logger } from "../utils/logger";
import { env } from "../config/env";
import { WebhookService } from "../modules/webhooks/webhook.service";
import { WalletService } from "../modules/wallets/wallet.service";
import { DaoService } from "../modules/dao/dao.service";

const prisma = new PrismaClient();

const connection = {
  url: env.REDIS_URL,
};

// 1. Queue Definition
export const transactionQueue = new Queue("blockchain-transactions", {
  connection,
});

/**
 * Operator-signed on-chain work. Every job here is a real transaction against
 * VittaGemsSettlement; the worker runs with concurrency 1 so the operator wallet's
 * nonces are strictly sequential.
 *
 *   process-mint      submitDepositProposal  -> PENDING_MINT_APPROVAL (no tokens yet)
 *   process-transfer  transfer               (SETTLEMENT_AGENT)
 *   process-lock      requestWithdrawal      -> ON_HOLD
 *   process-expire    expireDepositProposal / expireWithdrawalProposal (sweeper)
 *
 * Minting and burning themselves happen inside the contract when DAO members vote
 * (DaoService.castVote), not here.
 */
const processJob = async (job: Job) => {
  // Sweeper job: no Transaction row, just an on-chain expiry + DB sync.
  if (job.name === "process-expire") {
    await DaoService.expireOnChain(job.data.proposalId);
    return;
  }

  const { transactionId, proposalId, toAddress, amount, referenceId, corridor, bankReference, proofHash, windowSeconds } =
    job.data;

  logger.info(`Processing blockchain job ${job.name} for tx ${transactionId}`);

  const tx = await prisma.transaction.findUnique({ where: { id: transactionId } });

  if (!tx || tx.status !== "PENDING") {
    logger.warn(`Transaction ${transactionId} is no longer pending (status: ${tx?.status})`);
    return;
  }

  await prisma.transaction.update({ where: { id: transactionId }, data: { status: "SUBMITTED" } });

  try {
    let status: "CONFIRMED" | "AWAITING_APPROVAL" = "CONFIRMED";
    let txHash: string;
    let webhookEvent = `${tx.type.toLowerCase()}.completed`;

    if (tx.type === "MINT") {
      // Re-check at signing time: a wallet revoked or un-KYC'd while this job sat in the
      // queue must not get a proposal. The contract re-checks too (kycVerified modifier).
      await WalletService.assertEligible(toAddress, "destination");
      const result = await blockchainService.submitDepositProposal({
        referenceId,
        partnerAddress: toAddress,
        amount,
        corridor: corridor || env.DEFAULT_CORRIDOR,
        bankReference,
        proofHash,
      });
      txHash = result.txHash;
      status = "AWAITING_APPROVAL"; // minted later, by the contract, on DAO quorum
      webhookEvent = "mint.submitted";
      await prisma.transaction.update({
        where: { id: transactionId },
        data: { status, blockchainTxHash: txHash },
      });
      await DaoService.markDepositSubmitted(proposalId, result);
    } else if (tx.type === "TRANSFER") {
      if (tx.fromAddress) await WalletService.assertEligible(tx.fromAddress, "sending");
      await WalletService.assertEligible(toAddress, "receiving");
      await blockchainService.ensureOperatorRoles();
      txHash = (await blockchainService.transfer(referenceId, toAddress, amount)).txHash;
    } else if (tx.type === "LOCK") {
      if (tx.fromAddress) await WalletService.assertEligible(tx.fromAddress, "source");
      const result = await blockchainService.requestWithdrawal(referenceId, windowSeconds ?? 0);
      txHash = result.txHash;
      await prisma.transaction.update({ where: { id: transactionId }, data: { status, blockchainTxHash: txHash } });
      await DaoService.markWithdrawalLocked(proposalId, result);
    } else {
      throw new Error(`Unsupported transaction type ${tx.type}`);
    }

    if (status === "CONFIRMED" && tx.type === "TRANSFER") {
      await prisma.transaction.update({ where: { id: transactionId }, data: { status, blockchainTxHash: txHash } });
    }

    await WebhookService.dispatch(tx.clientId, webhookEvent, {
      transactionId: tx.id,
      amount: tx.amount,
      status,
      blockchainTxHash: txHash,
    });

    logger.info(`Transaction ${transactionId} (${tx.type}) on-chain as ${txHash}, status ${status}`);
  } catch (error: any) {
    logger.error(`Blockchain job failed for tx ${transactionId}`, error);
    const reason = error.message || "Blockchain error";

    // The transaction may have been mined even though we could not confirm it (RPC rate limit,
    // timeout). If the chain already holds the proposal, adopt it instead of reporting a failure.
    if (proposalId && (tx.type === "MINT" || tx.type === "LOCK")) {
      const recovered = await DaoService.recoverSubmission(proposalId).catch(() => false);
      if (recovered) {
        logger.warn(`Job for tx ${transactionId} errored (${reason.slice(0, 120)}) but the chain has the proposal; recovered.`);
        return;
      }
    }

    await prisma.transaction.update({
      where: { id: transactionId },
      data: { status: "FAILED", failureReason: reason },
    });

    if (proposalId) {
      await DaoService.markSubmissionFailed(proposalId, reason).catch((e) =>
        logger.error(`Could not record failure for proposal ${proposalId}: ${e.message}`),
      );
    }

    await WebhookService.dispatch(tx.clientId, `${tx.type.toLowerCase()}.failed`, {
      transactionId: tx.id,
      error: reason,
    });

    throw error; // Let BullMQ handle retries if configured
  }
};

export const transactionWorker = new Worker("blockchain-transactions", processJob, {
  connection,
  concurrency: 1, // Strictly 1: sequential on-chain transactions to eliminate nonce collisions and gaps
});

transactionWorker.on("completed", (job) => {
  logger.debug(`Job ${job.id} has completed!`);
});

transactionWorker.on("failed", (job, err) => {
  logger.error(`Job ${job?.id} has failed with ${err.message}`);
});
