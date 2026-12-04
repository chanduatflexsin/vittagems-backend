import { PrismaClient, Prisma } from "@prisma/client";
import crypto from "crypto";
import { ethers } from "ethers";
import { env } from "../../config/env";
import { logger } from "../../utils/logger";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../utils/errors";
import { transactionQueue } from "../../workers/transaction.worker";
import { WebhookService } from "../webhooks/webhook.service";
import { DocumentService } from "../documents/document.service";
import { blockchainService, ParsedEvent, TxResult } from "../../blockchain/BlockchainService";
import { daoSigners } from "../../blockchain/DaoSignerRegistry";

const prisma = new PrismaClient();

/**
 * On-chain DAO verification of fiat movements (VittaGemsSettlement).
 *
 * Deposit:    submitDepositProposal -> PENDING_MINT_APPROVAL on-chain, nothing minted
 *             -> members call voteOnDeposit from their own DAO_MEMBER wallets
 *             -> daoQuorum approvals: the contract mints (MintCompleted)
 *             -> daoQuorum rejections / expiry: REJECTED, nothing minted
 *
 * Withdrawal: requestWithdrawal locks the settlement (ON_HOLD) -> payout proof is
 *             submitted on-chain -> members call voteOnWithdrawal
 *             -> daoQuorum approvals: hold lifted and burned (BurnCompleted, CLOSED)
 *             -> daoQuorum rejections / expiry: hold lifted, funds released back
 *
 * The chain is the source of truth. `Proposal` rows are a cache that is refreshed
 * from the vote receipt and, for anything cast outside this API, by the sweeper.
 */

const PROPOSAL_INCLUDE = {
  client: { select: { id: true, name: true } },
  deposit: { include: { Documents: { orderBy: { createdAt: "asc" as const } } } },
  withdrawal: { include: { Documents: { orderBy: { createdAt: "asc" as const } } } },
  Votes: {
    include: { member: { select: { id: true, name: true, walletAddress: true } } },
    orderBy: { createdAt: "asc" as const },
  },
  Events: { orderBy: { createdAt: "asc" as const } },
};

type FullProposal = Prisma.ProposalGetPayload<{ include: typeof PROPOSAL_INCLUDE }>;
export type ProposalRow = Prisma.ProposalGetPayload<Record<string, never>>;

const OPEN_STATES = ["QUEUED", "PENDING"];

const hashToken = (token: string) =>
  crypto.createHmac("sha256", env.API_KEY_SECRET).update(token).digest("hex");

const secondsRemaining = (expiresAt: Date | null) =>
  expiresAt ? Math.max(0, Math.round((expiresAt.getTime() - Date.now()) / 1000)) : null;

/** A hint about the transaction that just changed chain state (receipt events). */
export interface SyncHint {
  txHash?: string;
  events?: ParsedEvent[];
}

let sweeping = false;

export class DaoService {
  // ── Members ────────────────────────────────────────────────────

  /**
   * Register a DAO member bound to its own wallet (admin action). The wallet must already hold
   * DAO_MEMBER on the settlement contract (granted by the admin with assignRole). The member signs
   * in with that wallet and casts votes from it, so no secret is stored here.
   */
  static async registerMember(name: string, walletAddress: string) {
    if (!name || !name.trim()) throw new ValidationError("name is required");
    if (!walletAddress || !ethers.isAddress(walletAddress)) {
      throw new ValidationError("walletAddress (the member's DAO_MEMBER wallet) is required");
    }
    const address = ethers.getAddress(walletAddress);
    if (!(await blockchainService.hasRole("DAO_MEMBER", address))) {
      throw new ForbiddenError(
        `${address} does not hold DAO_MEMBER on the settlement contract; grant it with assignRole first.`,
        "NOT_DAO_MEMBER_ONCHAIN",
      );
    }
    const dup = await prisma.daoMember.findUnique({ where: { walletAddress: address } });
    if (dup && dup.isActive) throw new ConflictError(`Wallet ${address} is already registered to DAO member ${dup.name}`);

    // tokenHash is required and unique; wallet members never use a token, so store an unusable random value.
    const tokenHash = hashToken(`unused-${crypto.randomBytes(24).toString("hex")}`);
    const member = dup
      ? await prisma.daoMember.update({ where: { id: dup.id }, data: { name: name.trim(), isActive: true } })
      : await prisma.daoMember.create({ data: { name: name.trim(), walletAddress: address, tokenHash } });
    logger.info(`DAO member registered: ${member.name} (${member.id}) wallet ${address}`);
    return { memberId: member.id, name: member.name, walletAddress: address, isActive: true };
  }

  static async deactivateMember(memberId: string) {
    await prisma.daoMember.update({ where: { id: memberId }, data: { isActive: false } });
    logger.info(`DAO member deactivated: ${memberId}`);
    return { memberId, isActive: false };
  }

  static async authenticate(token?: string) {
    if (!token) throw new UnauthorizedError("Missing X-DAO-Token header. DAO endpoints require a member token.");
    const member = await prisma.daoMember.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!member || !member.isActive) throw new UnauthorizedError("Invalid or deactivated DAO member token");
    return member;
  }

  /** Resolve the member behind a wallet-login session. */
  static async memberById(memberId?: string) {
    const member = memberId ? await prisma.daoMember.findUnique({ where: { id: memberId } }) : null;
    if (!member || !member.isActive) throw new UnauthorizedError("DAO member is deactivated or unknown");
    return member;
  }

  /** Quorum and windows are contract configuration (setDaoConfig); read them from the chain. */
  static async config() {
    const [chain, activeMembers] = await Promise.all([
      blockchainService.getDaoConfig(),
      prisma.daoMember.count({ where: { isActive: true } }),
    ]);
    return {
      enabled: true,
      source: "chain",
      quorum: chain.quorum,
      activeMembers,
      quorumReachable: activeMembers >= chain.quorum,
      settlementAddress: env.VITTAGEM_CONTRACT_ADDRESS,
      chainId: env.CHAIN_ID,
      depositWindowSeconds: chain.depositWindowSeconds,
      withdrawalWindowSeconds: chain.withdrawalWindowSeconds,
      extensionSeconds: chain.extensionSeconds,
      maxExtensions: chain.maxExtensions,
    };
  }

  // ── Proposal bookkeeping ───────────────────────────────────────

  static async addEvent(proposalId: string, type: string, message: string, actor = "system") {
    await prisma.proposalEvent.create({ data: { proposalId, type, message, actor } });
  }

  /** Create the DB mirror for a deposit whose on-chain submission is queued. */
  static async createDepositProposal(args: {
    clientId: string;
    depositId: string;
    referenceId: string;
    amount: Prisma.Decimal | string;
    partnerAddress: string;
    bankReference: string;
    proofHash: string;
  }) {
    const proposal = await prisma.proposal.create({
      data: {
        clientId: args.clientId,
        type: "DEPOSIT",
        state: "QUEUED",
        amount: args.amount,
        providerAddress: args.partnerAddress,
        referenceId: args.referenceId,
        depositId: args.depositId,
        proofReference: args.bankReference,
        documentHash: args.proofHash,
      },
    });
    await this.addEvent(
      proposal.id,
      "CREATED",
      `Deposit ${args.amount} with bank reference ${args.bankReference} (proof ${args.proofHash}) queued for on-chain submission.`,
      "client",
    );
    return proposal;
  }

  static async createWithdrawalProposal(args: {
    clientId: string;
    withdrawalId: string;
    referenceId: string;
    amount: Prisma.Decimal | string;
    providerAddress: string;
  }) {
    const proposal = await prisma.proposal.create({
      data: {
        clientId: args.clientId,
        type: "WITHDRAWAL",
        state: "QUEUED",
        amount: args.amount,
        providerAddress: args.providerAddress,
        referenceId: args.referenceId,
        withdrawalId: args.withdrawalId,
      },
    });
    await this.addEvent(
      proposal.id,
      "CREATED",
      `Withdrawal of ${args.amount} requested for settlement ${args.referenceId}; the on-chain lock is queued.`,
      "client",
    );
    return proposal;
  }

  /** The deposit proposal is on-chain (PENDING_MINT_APPROVAL): open the DAO vote. */
  static async markDepositSubmitted(proposalId: string, result: TxResult) {
    const p = await prisma.proposal.findUniqueOrThrow({ where: { id: proposalId } });
    const [chain, cfg] = await Promise.all([
      blockchainService.getDepositProposal(p.referenceId!),
      blockchainService.getDaoConfig(),
    ]);
    await prisma.proposal.update({
      where: { id: proposalId },
      data: {
        state: "PENDING",
        onChainStatus: chain.status,
        expiresAt: chain.expiresAt,
        quorumRequired: cfg.quorum,
        ...(result.txHash ? { requestTxHash: result.txHash } : {}),
      },
    });
    if (p.depositId) {
      await prisma.deposit.update({ where: { id: p.depositId }, data: { status: "PENDING_MINT_APPROVAL" } });
    }
    await this.addEvent(
      proposalId,
      "SUBMITTED",
      `Deposit proposal submitted on-chain (tx ${result.txHash || "recovered from chain"}); settlement is PENDING_MINT_APPROVAL. ` +
        `${cfg.quorum} DAO approval(s) needed before ${chain.expiresAt.toISOString()}.`,
      "chain",
    );
    await this.warnIfQuorumUnreachable(proposalId, cfg.quorum);
    await WebhookService.dispatch(p.clientId, "deposit.verification_requested", {
      proposalId,
      referenceId: p.referenceId,
      expiresAt: chain.expiresAt,
    });
  }

  /** requestWithdrawal confirmed: the settlement is ON_HOLD, waiting for the payout proof. */
  static async markWithdrawalLocked(proposalId: string, result: TxResult) {
    const p = await prisma.proposal.findUniqueOrThrow({ where: { id: proposalId } });
    const [chain, cfg] = await Promise.all([
      blockchainService.getWithdrawalProposal(p.referenceId!),
      blockchainService.getDaoConfig(),
    ]);
    await prisma.proposal.update({
      where: { id: proposalId },
      data: {
        state: "PENDING",
        onChainStatus: chain.status,
        expiresAt: chain.expiresAt,
        quorumRequired: cfg.quorum,
        ...(result.txHash ? { requestTxHash: result.txHash, lockTxHash: result.txHash } : {}),
      },
    });
    if (p.withdrawalId) {
      await prisma.withdrawal.updateMany({
        where: { id: p.withdrawalId, status: { in: ["LOCK_PENDING", "FAILED"] } },
        data: { status: "LOCKED" },
      });
    }
    await this.addEvent(
      proposalId,
      "LOCKED",
      `Settlement locked on-chain (ON_HOLD, tx ${result.txHash}). Pay out, then submit the payout proof before ${chain.expiresAt.toISOString()}.`,
      "chain",
    );
    await this.warnIfQuorumUnreachable(proposalId, cfg.quorum);
  }

  /** The on-chain submission failed: nothing was created on-chain, so close the request out. */
  static async markSubmissionFailed(proposalId: string, reason: string) {
    const p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p || !OPEN_STATES.includes(p.state)) return;
    await prisma.proposal.update({
      where: { id: proposalId },
      data: { state: "FAILED", failureReason: reason, resolvedAt: new Date(), resolutionMessage: reason },
    });
    if (p.type === "WITHDRAWAL" && p.withdrawalId) {
      await prisma.withdrawal.update({ where: { id: p.withdrawalId }, data: { status: "FAILED" } });
      await prisma.transaction.updateMany({
        where: { withdrawalId: p.withdrawalId, type: "BURN", status: "AWAITING_APPROVAL" },
        data: { status: "FAILED", failureReason: reason },
      });
    }
    await this.addEvent(proposalId, "FAILED", `On-chain submission failed: ${reason}`, "chain");
  }

  /**
   * If the on-chain submission actually succeeded but we recorded a failure (an RPC error while
   * waiting for the receipt, a restart mid-job), adopt the chain's state. Returns true when recovered.
   */
  static async recoverSubmission(proposalId: string): Promise<boolean> {
    const p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p || !p.referenceId || !["QUEUED", "FAILED"].includes(p.state)) return false;

    if (p.type === "DEPOSIT") {
      const chain = await blockchainService.getDepositProposal(p.referenceId);
      if (!chain.exists) return false;
      const txHash = (await blockchainService.findEventTx("DepositProposalCreated", p.referenceId)) ?? "";
      await this.markDepositSubmitted(proposalId, { txHash, blockNumber: 0, events: [] });
      await prisma.transaction.updateMany({
        where: { proposalId, type: "MINT", status: { in: ["FAILED", "SUBMITTED", "PENDING"] } },
        data: { status: "AWAITING_APPROVAL", failureReason: null, ...(txHash ? { blockchainTxHash: txHash } : {}) },
      });
    } else {
      const chain = await blockchainService.getWithdrawalProposal(p.referenceId);
      if (!chain.exists) return false;
      const txHash = (await blockchainService.findEventTx("WithdrawalRequested", p.referenceId)) ?? "";
      await this.markWithdrawalLocked(proposalId, { txHash, blockNumber: 0, events: [] });
      await prisma.transaction.updateMany({
        where: { proposalId, type: "LOCK", status: { in: ["FAILED", "SUBMITTED", "PENDING"] } },
        data: { status: "CONFIRMED", failureReason: null, ...(txHash ? { blockchainTxHash: txHash } : {}) },
      });
    }
    await prisma.proposal.update({ where: { id: proposalId }, data: { failureReason: null, resolutionMessage: null, resolvedAt: null } });
    await this.addEvent(proposalId, "RECOVERED", "The submission had reached the chain; state recovered from on-chain data.", "chain");
    logger.info(`Recovered proposal ${proposalId} (${p.referenceId}) from chain state`);
    return true;
  }

  /**
   * Fill in transaction hashes that could not be read when a proposal was resolved (the lookup is
   * an eth_getLogs call that public RPCs throttle). Idempotent; a couple of proposals per call.
   */
  static async backfillHashes(limit = 2) {
    const rows = await prisma.proposal.findMany({
      where: {
        createdAt: { gte: new Date(Date.now() - 48 * 3600_000) },
        referenceId: { not: null },
        OR: [{ state: "EXECUTED", executeTxHash: null }, { state: { in: ["PENDING", "EXECUTED"] }, requestTxHash: null }],
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    for (const p of rows) {
      const ref = p.referenceId!;
      const data: Record<string, string> = {};
      if (p.state === "EXECUTED" && !p.executeTxHash) {
        const evName = p.type === "DEPOSIT" ? "MintCompleted" : "BurnCompleted";
        const h = (await this.hashFromVotes(p.id, evName)) ?? (await blockchainService.findEventTx(evName, ref));
        if (h) data.executeTxHash = h;
        if (h) {
          const tx = await prisma.transaction.findFirst({
            where: p.type === "DEPOSIT" ? { depositId: p.depositId ?? undefined, type: "MINT" } : { withdrawalId: p.withdrawalId ?? undefined, type: "BURN" },
            orderBy: { createdAt: "desc" },
          });
          if (tx && tx.blockchainTxHash !== h) {
            try {
              await prisma.transaction.update({ where: { id: tx.id }, data: { blockchainTxHash: h } });
            } catch {
              /* unique: the hash is already stored on a sibling row for the same reference */
            }
          }
        }
      }
      if (!p.requestTxHash) {
        const h = await blockchainService.findEventTx(p.type === "DEPOSIT" ? "DepositProposalCreated" : "WithdrawalRequested", ref);
        if (h) { data.requestTxHash = h; if (p.type === "WITHDRAWAL") data.lockTxHash = h; }
      }
      if (Object.keys(data).length) {
        await prisma.proposal.update({ where: { id: p.id }, data });
        logger.info(`Backfilled transaction hashes for proposal ${p.id} (${ref})`);
      }
    }
    return rows.length;
  }

  private static async warnIfQuorumUnreachable(proposalId: string, quorum: number) {
    const active = await prisma.daoMember.count({ where: { isActive: true } });
    if (active < quorum) {
      await this.addEvent(
        proposalId,
        "WARNING",
        `Only ${active} active DAO member(s) registered here but the contract requires ${quorum} approvals.`,
      );
    }
  }

  // ── Reads ──────────────────────────────────────────────────────

  static async latestForDeposit(depositId: string) {
    return prisma.proposal.findFirst({ where: { depositId, type: "DEPOSIT" }, orderBy: { createdAt: "desc" } });
  }

  static async latestForWithdrawal(withdrawalId: string) {
    return prisma.proposal.findFirst({ where: { withdrawalId, type: "WITHDRAWAL" }, orderBy: { createdAt: "desc" } });
  }

  /** The slice of a proposal a client is shown (no member identities). */
  static verificationSummary(p: ProposalRow | null) {
    if (!p) return null;
    return {
      proposalId: p.id,
      state: p.state,
      onChainStatus: p.onChainStatus,
      votesFor: p.votesFor,
      votesAgainst: p.votesAgainst,
      quorumRequired: p.quorumRequired,
      expiresAt: p.expiresAt,
      secondsRemaining: p.state === "PENDING" ? secondsRemaining(p.expiresAt) : null,
      extensionCount: p.extensionCount,
      bankDelayFlagged: p.bankDelayFlagged,
      awaitingPayoutProof: p.type === "WITHDRAWAL" && p.state === "PENDING" && !p.payoutReference,
      payoutReference: p.payoutReference,
      resolutionMessage: p.resolutionMessage,
      requestTxHash: p.requestTxHash,
      lockTxHash: p.lockTxHash,
      proofTxHash: p.proofTxHash,
      releaseTxHash: p.releaseTxHash,
      executeTxHash: p.executeTxHash,
      failureReason: p.failureReason,
    };
  }

  /** The full proposal a DAO member reviews. */
  static serialize(p: FullProposal, memberId?: string, activeMembers?: number) {
    const myVote = memberId ? p.Votes.find((v) => v.memberId === memberId) : undefined;
    const docs = p.deposit?.Documents ?? p.withdrawal?.Documents ?? [];
    return {
      proposalId: p.id,
      type: p.type,
      state: p.state,
      onChainStatus: p.onChainStatus,
      client: p.client,
      amount: p.amount.toString(),
      currency: p.deposit?.currency ?? null,
      referenceId: p.referenceId,
      providerAddress: p.providerAddress,
      deposit: p.deposit ? { id: p.deposit.id, status: p.deposit.status } : null,
      withdrawal: p.withdrawal
        ? { id: p.withdrawal.id, status: p.withdrawal.status, bankDetails: p.withdrawal.bankDetails }
        : null,
      evidence: {
        bankReference: p.proofReference,
        proofHash: p.documentHash,
        payoutReference: p.payoutReference,
        payoutProofHash: p.payoutProofHash,
        payoutSubmittedAt: p.payoutSubmittedAt,
      },
      awaitingPayoutProof: p.type === "WITHDRAWAL" && !p.payoutReference,
      documents: docs.map((d) => DocumentService.serialize(d)),
      votes: {
        for: p.votesFor,
        against: p.votesAgainst,
        quorumRequired: p.quorumRequired,
        activeMembers: activeMembers ?? null,
        list: p.Votes.map((v) => ({
          memberId: v.memberId,
          memberName: v.member.name,
          wallet: v.member.walletAddress,
          decision: v.decision,
          comment: v.comment,
          txHash: v.txHash,
          createdAt: v.createdAt,
        })),
      },
      myVote: myVote?.decision ?? null,
      canVote:
        !!memberId &&
        !myVote &&
        p.state === "PENDING" &&
        !(p.type === "WITHDRAWAL" && !p.payoutReference),
      window: {
        expiresAt: p.expiresAt,
        secondsRemaining: p.state === "PENDING" ? secondsRemaining(p.expiresAt) : null,
        extensionCount: p.extensionCount,
        bankDelayFlagged: p.bankDelayFlagged,
      },
      outcome: {
        resolutionMessage: p.resolutionMessage,
        resolvedAt: p.resolvedAt,
        failureReason: p.failureReason,
        requestTxHash: p.requestTxHash,
        lockTxHash: p.lockTxHash,
        proofTxHash: p.proofTxHash,
        releaseTxHash: p.releaseTxHash,
        executeTxHash: p.executeTxHash,
      },
      timeline: p.Events.map((e) => ({ type: e.type, actor: e.actor, message: e.message, createdAt: e.createdAt })),
      createdAt: p.createdAt,
    };
  }

  static async listProposals(memberId: string, filter: { state?: string; type?: string } = {}) {
    const [rows, activeMembers] = await Promise.all([
      prisma.proposal.findMany({
        where: {
          ...(filter.state ? { state: filter.state } : {}),
          ...(filter.type ? { type: filter.type } : {}),
        },
        include: PROPOSAL_INCLUDE,
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      prisma.daoMember.count({ where: { isActive: true } }),
    ]);
    const items = rows.map((r) => this.serialize(r, memberId, activeMembers));
    return {
      items,
      needsMyVote: items.filter((i) => i.canVote).length,
      awaitingPayoutProof: items.filter((i) => i.state === "PENDING" && i.awaitingPayoutProof).length,
    };
  }

  static async getProposal(proposalId: string, memberId?: string) {
    const p = await prisma.proposal.findUnique({ where: { id: proposalId }, include: PROPOSAL_INCLUDE });
    if (!p) throw new NotFoundError("Proposal not found");
    const activeMembers = await prisma.daoMember.count({ where: { isActive: true } });
    return this.serialize(p, memberId, activeMembers);
  }

  // ── Voting (on-chain, from the member's own wallet) ────────────

  static async castVote(
    proposalId: string,
    member: { id: string; name: string; walletAddress?: string | null },
    decision: string,
    comment?: string,
  ) {
    const normalized = String(decision || "").toUpperCase();
    if (normalized !== "APPROVE" && normalized !== "REJECT") {
      throw new ValidationError("decision must be APPROVE or REJECT");
    }
    const approve = normalized === "APPROVE";
    const trimmed = comment?.trim() ?? "";
    if (!approve && !trimmed) {
      throw new ValidationError("A comment explaining the rejection is required");
    }
    if (!member.walletAddress) {
      throw new ForbiddenError("This DAO member has no DAO_MEMBER wallet bound; it cannot vote on-chain.", "DAO_WALLET_MISSING");
    }

    // Refresh from the chain first: the proposal may have been resolved or expired meanwhile.
    let p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p) throw new NotFoundError("Proposal not found");
    if (p.state === "PENDING") p = await this.sync(proposalId);
    if (p.state !== "PENDING") throw new ConflictError(`Voting is closed: this proposal is ${p.state}`);
    if (p.expiresAt && p.expiresAt.getTime() <= (await blockchainService.getChainTimestamp()) * 1000) {
      throw new ConflictError("Voting is closed: the verification window has expired");
    }

    const ref = p.referenceId!;
    if (p.type === "WITHDRAWAL") {
      const chain = await blockchainService.getWithdrawalProposal(ref);
      if (!chain.payoutProofSubmitted) {
        throw new ConflictError(
          "This withdrawal cannot be voted on yet: the payout proof has not been submitted on-chain, so there is nothing to verify.",
        );
      }
    }

    const { signer, address } = daoSigners.get(member.walletAddress);
    if (!(await blockchainService.hasRole("DAO_MEMBER", address))) {
      throw new ForbiddenError(`${address} no longer holds DAO_MEMBER on-chain`, "NOT_DAO_MEMBER_ONCHAIN");
    }

    let result: TxResult;
    try {
      result =
        p.type === "DEPOSIT"
          ? await blockchainService.voteOnDeposit(signer, ref, approve, trimmed)
          : await blockchainService.voteOnWithdrawal(signer, ref, approve, trimmed);
    } catch (error) {
      if (error instanceof AppError && /Already voted/i.test(error.message)) {
        throw new ConflictError("You have already voted on this proposal");
      }
      if (error instanceof AppError && /expired|not pending/i.test(error.message)) {
        await this.sync(proposalId).catch(() => undefined);
        throw new ConflictError(`Voting is closed: ${error.message}`);
      }
      throw error;
    }

    await prisma.proposalVote.upsert({
      where: { proposalId_memberId: { proposalId, memberId: member.id } },
      create: { proposalId, memberId: member.id, decision: normalized, comment: trimmed || null, txHash: result.txHash },
      update: {},
    });
    await this.addEvent(
      proposalId,
      "VOTE",
      `${member.name} voted ${normalized} on-chain${trimmed ? `: "${trimmed}"` : ""} (tx ${result.txHash})`,
      member.name,
    );

    await this.sync(proposalId, { txHash: result.txHash, events: result.events });
    return this.getProposal(proposalId, member.id);
  }

  /**
   * The member voted from their own wallet (MetaMask): verify the mined transaction really is
   * their vote on this proposal, record it, and sync the outcome (mint / burn / release) from the chain.
   */
  static async confirmVote(
    proposalId: string,
    member: { id: string; name: string; walletAddress?: string | null },
    txHash: string,
  ) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash || "")) throw new ValidationError("txHash must be a 32-byte transaction hash");
    if (!member.walletAddress) throw new ForbiddenError("This DAO member has no wallet bound", "DAO_WALLET_MISSING");
    const p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p || !p.referenceId) throw new NotFoundError("Proposal not found");

    const receipt = await blockchainService.getReceipt(txHash);
    if (!receipt) throw new ConflictError("That transaction is not mined yet. Wait for confirmation and retry.");
    if (receipt.status !== 1) throw new ValidationError("That transaction reverted on-chain");
    // Do not require receipt.to to be the settlement contract: wallets may route a vote through a
    // forwarder/smart-account. parseEvents keeps only logs emitted by the settlement contract, and the
    // vote event below must name this member as the voter, so the receipt is still fully verified.
    const events = blockchainService.parseEvents(receipt.logs);
    const voteEventName = p.type === "DEPOSIT" ? "DepositVoteCast" : "WithdrawalVoteCast";
    const refHash = ethers.id(p.referenceId);
    const vote = events.find(
      (e) =>
        e.name === voteEventName &&
        String(e.args.voter).toLowerCase() === member.walletAddress!.toLowerCase() &&
        (e.args.referenceId?.hash ?? "").toLowerCase() === refHash.toLowerCase(),
    );
    if (!vote) {
      throw new ValidationError("That transaction does not contain your vote on this proposal");
    }

    const approve = Boolean(vote.args.approve);
    const comment = String(vote.args.comment || "");
    await prisma.proposalVote.upsert({
      where: { proposalId_memberId: { proposalId, memberId: member.id } },
      create: { proposalId, memberId: member.id, decision: approve ? "APPROVE" : "REJECT", comment: comment || null, txHash },
      update: {},
    });
    await this.addEvent(
      proposalId,
      "VOTE",
      `${member.name} voted ${approve ? "APPROVE" : "REJECT"} on-chain${comment ? `: "${comment}"` : ""} (tx ${txHash})`,
      member.name,
    );
    await this.sync(proposalId, { txHash, events });

    // The sweeper may have resolved this proposal a moment before this confirmation arrived, without
    // knowing which transaction did it. This receipt does: record it.
    const terminal = events.find((e) => ["MintCompleted", "BurnCompleted", "DepositProposalRejected", "WithdrawalRejected"].includes(e.name));
    if (terminal) {
      const fresh = await prisma.proposal.findUnique({ where: { id: proposalId } });
      if (fresh && fresh.state !== "PENDING" && !fresh.executeTxHash && !fresh.releaseTxHash) {
        const data = terminal.name === "WithdrawalRejected" ? { releaseTxHash: txHash } : { executeTxHash: txHash };
        await prisma.proposal.update({ where: { id: proposalId }, data });
        if (terminal.name === "MintCompleted" || terminal.name === "BurnCompleted") {
          const tx = await prisma.transaction.findFirst({
            where: terminal.name === "MintCompleted" ? { depositId: fresh.depositId ?? undefined, type: "MINT" } : { withdrawalId: fresh.withdrawalId ?? undefined, type: "BURN" },
            orderBy: { createdAt: "desc" },
          });
          if (tx && !tx.blockchainTxHash) {
            try { await prisma.transaction.update({ where: { id: tx.id }, data: { blockchainTxHash: txHash } }); } catch { /* sibling row has it */ }
          }
        }
      }
    }
    return this.getProposal(proposalId, member.id);
  }

  // ── Chain -> DB synchronisation ────────────────────────────────

  /** Atomically move an open proposal to `state`. False if something else already resolved it. */
  private static async transition(proposalId: string, state: string, message: string, extra: Prisma.ProposalUpdateManyMutationInput = {}) {
    const { count } = await prisma.proposal.updateMany({
      where: { id: proposalId, state: { in: OPEN_STATES } },
      data: { state, resolutionMessage: message, resolvedAt: new Date(), ...extra },
    });
    return count === 1;
  }

  /** The hash of the transaction that emitted `eventName`: the hint if it carries it, else a chain lookup. */
  private static async terminalTx(eventName: string, referenceId: string, hint?: SyncHint, proposalId?: string) {
    if (hint?.txHash && hint.events?.some((e) => e.name === eventName)) return hint.txHash;
    // The vote that resolved the proposal is one of the recorded votes: read its receipt (works on any RPC).
    if (proposalId) {
      const fromVote = await this.hashFromVotes(proposalId, eventName);
      if (fromVote) return fromVote;
    }
    return blockchainService.findEventTx(eventName, referenceId);
  }

  /** The recorded vote transaction whose receipt emitted `eventName`, if any. */
  static async hashFromVotes(proposalId: string, eventName: string): Promise<string | null> {
    const votes = await prisma.proposalVote.findMany({ where: { proposalId, txHash: { not: null } }, orderBy: { createdAt: "desc" } });
    for (const v of votes) {
      try {
        const receipt = await blockchainService.getReceipt(v.txHash!);
        if (receipt && blockchainService.parseEvents(receipt.logs).some((e) => e.name === eventName)) return v.txHash!;
      } catch {
        /* try the next vote */
      }
    }
    return null;
  }

  /**
   * Bring a proposal row in line with the chain: vote counts, window, and - when the
   * contract has resolved it - the mint / burn / release outcome. Idempotent; safe to
   * call from the vote path, the sweeper or after an expiry transaction.
   */
  static async sync(proposalId: string, hint?: SyncHint): Promise<ProposalRow> {
    const p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p) throw new NotFoundError("Proposal not found");
    if (!p.referenceId || p.state === "QUEUED") return p;
    return p.type === "DEPOSIT" ? this.syncDeposit(p, hint) : this.syncWithdrawal(p, hint);
  }

  private static async syncDeposit(p: ProposalRow, hint?: SyncHint) {
    const ref = p.referenceId!;
    const chain = await blockchainService.getDepositProposal(ref);
    if (!chain.exists) return p;

    const updated = await prisma.proposal.update({
      where: { id: p.id },
      data: {
        votesFor: chain.approvals,
        votesAgainst: chain.rejections,
        expiresAt: chain.expiresAt,
        onChainStatus: chain.status,
      },
    });
    if (!OPEN_STATES.includes(p.state) || chain.status === "PENDING") return updated;

    if (chain.status === "APPROVED") {
      const settlement = await blockchainService.getSettlement(ref);
      const mintTx = await this.terminalTx("MintCompleted", ref, hint, p.id);
      const message = `Deposit approved by the DAO (${chain.approvals}/${updated.quorumRequired}); ${blockchainService.fromUnits(settlement.amount)} minted on-chain.`;
      if (!(await this.transition(p.id, "EXECUTED", message, { executeTxHash: mintTx }))) return updated;
      if (p.depositId) await prisma.deposit.update({ where: { id: p.depositId }, data: { status: "MINTED" } });
      await prisma.transaction.updateMany({
        where: { depositId: p.depositId ?? undefined, type: "MINT", status: { in: ["AWAITING_APPROVAL", "SUBMITTED", "PENDING"] } },
        data: { status: "CONFIRMED", ...(mintTx ? { blockchainTxHash: mintTx } : {}) },
      });
      await this.addEvent(p.id, "EXECUTED", `${message} (tx ${mintTx ?? "unknown"})`, "chain");
      await WebhookService.dispatch(p.clientId, "mint.completed", {
        proposalId: p.id,
        referenceId: ref,
        amount: p.amount,
        status: "CONFIRMED",
        blockchainTxHash: mintTx,
      });
    } else {
      const expired = chain.status === "EXPIRED";
      const eventName = expired ? "DepositProposalExpired" : "DepositProposalRejected";
      const endTx = await this.terminalTx(eventName, ref, hint, p.id);
      const reasons = expired
        ? []
        : (await prisma.proposalVote.findMany({ where: { proposalId: p.id, decision: "REJECT" }, select: { comment: true } }))
            .map((r) => r.comment)
            .filter(Boolean);
      const message = expired
        ? "Deposit was not approved before the voting window closed. Nothing was minted."
        : `Deposit rejected by the DAO${reasons.length ? ` (${reasons.join("; ")})` : ""}. Nothing was minted.`;
      const state = expired ? "EXPIRED" : "REJECTED";
      if (!(await this.transition(p.id, state, message, { executeTxHash: endTx }))) return updated;
      if (p.depositId) await prisma.deposit.update({ where: { id: p.depositId }, data: { status: state } });
      await prisma.transaction.updateMany({
        where: { depositId: p.depositId ?? undefined, type: "MINT", status: { in: ["AWAITING_APPROVAL", "SUBMITTED", "PENDING"] } },
        data: { status: "FAILED", failureReason: message },
      });
      await this.addEvent(p.id, state, `${message} (tx ${endTx ?? "unknown"})`, "chain");
      await WebhookService.dispatch(p.clientId, `deposit.${state.toLowerCase()}`, { proposalId: p.id, referenceId: ref, reason: message });
      await WebhookService.dispatch(p.clientId, "mint.failed", { proposalId: p.id, referenceId: ref, error: message });
    }
    return prisma.proposal.findUniqueOrThrow({ where: { id: p.id } });
  }

  private static async syncWithdrawal(p: ProposalRow, hint?: SyncHint) {
    const ref = p.referenceId!;
    const chain = await blockchainService.getWithdrawalProposal(ref);
    if (!chain.exists) return p;

    const updated = await prisma.proposal.update({
      where: { id: p.id },
      data: {
        votesFor: chain.approvals,
        votesAgainst: chain.rejections,
        expiresAt: chain.expiresAt,
        extensionCount: chain.extensionsUsed,
        bankDelayFlagged: chain.extensionsUsed > 0,
        onChainStatus: chain.status,
        ...(chain.payoutProofSubmitted
          ? { payoutReference: chain.payoutBankReference, payoutProofHash: chain.payoutProofHash }
          : {}),
      },
    });
    if (!OPEN_STATES.includes(p.state)) return updated;

    if (chain.status === "PENDING") {
      if (chain.payoutProofSubmitted && p.withdrawalId) {
        await prisma.withdrawal.updateMany({
          where: { id: p.withdrawalId, status: "LOCKED" },
          data: { status: "PAYOUT_SUBMITTED" },
        });
      }
      return updated;
    }

    if (chain.status === "APPROVED") {
      const burnTx = await this.terminalTx("BurnCompleted", ref, hint, p.id);
      const message = "Payout verified by the DAO; the hold was lifted and the settlement burned on-chain (CLOSED).";
      if (!(await this.transition(p.id, "EXECUTED", message, { executeTxHash: burnTx }))) return updated;
      if (p.withdrawalId) {
        await prisma.withdrawal.update({ where: { id: p.withdrawalId }, data: { status: "SETTLED" } });
        await prisma.transaction.updateMany({
          where: { withdrawalId: p.withdrawalId, type: "BURN", status: { in: ["AWAITING_APPROVAL", "PENDING", "SUBMITTED"] } },
          data: { status: "CONFIRMED", ...(burnTx ? { blockchainTxHash: burnTx } : {}) },
        });
      }
      await this.addEvent(p.id, "EXECUTED", `${message} (tx ${burnTx ?? "unknown"})`, "chain");
      await WebhookService.dispatch(p.clientId, "withdrawal.verified", { proposalId: p.id, withdrawalId: p.withdrawalId });
      await WebhookService.dispatch(p.clientId, "burn.completed", {
        withdrawalId: p.withdrawalId,
        amount: p.amount,
        status: "CONFIRMED",
        blockchainTxHash: burnTx,
      });
    } else {
      const expired = chain.status === "EXPIRED";
      const releaseTx = await this.terminalTx(expired ? "WithdrawalExpired" : "WithdrawalRejected", ref, hint, p.id);
      const state = expired ? "EXPIRED" : "REJECTED";
      const message = expired
        ? "The payout was not verified before the window closed. The hold was lifted and your funds were released back on-chain."
        : "The DAO could not verify the payout. The hold was lifted and your funds were released back on-chain.";
      if (!(await this.transition(p.id, state, message, { releaseTxHash: releaseTx }))) return updated;
      if (p.withdrawalId) {
        await prisma.withdrawal.update({ where: { id: p.withdrawalId }, data: { status: "RELEASED" } });
        await prisma.transaction.updateMany({
          where: { withdrawalId: p.withdrawalId, type: "BURN", status: { in: ["AWAITING_APPROVAL", "PENDING", "SUBMITTED"] } },
          data: { status: "FAILED", failureReason: message },
        });
      }
      await this.addEvent(p.id, state, `${message} (tx ${releaseTx ?? "unknown"})`, "chain");
      await WebhookService.dispatch(p.clientId, "withdrawal.released", { proposalId: p.id, withdrawalId: p.withdrawalId, reason: message });
    }
    return prisma.proposal.findUniqueOrThrow({ where: { id: p.id } });
  }

  // ── Time window ────────────────────────────────────────────────

  /**
   * Extend a withdrawal's verification window (extendWithdrawalWindow). Clients may only
   * extend their own withdrawals; the contract enforces maxWithdrawalExtensions.
   */
  static async extend(proposalId: string, args: { actor: string; reason: string; clientId?: string }) {
    if (!args.reason?.trim()) {
      throw new ValidationError('reason is required (for example: "bank payout still processing")');
    }
    const p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p || (args.clientId && p.clientId !== args.clientId)) throw new NotFoundError("Proposal not found");
    if (p.type !== "WITHDRAWAL") throw new ValidationError("Only withdrawal windows can be extended");
    if (p.state !== "PENDING") throw new ConflictError(`Cannot extend: this proposal is already ${p.state}`);
    if (p.expiresAt && p.expiresAt.getTime() <= (await blockchainService.getChainTimestamp()) * 1000) {
      throw new ConflictError("Cannot extend: the window has already closed");
    }

    let result: TxResult;
    try {
      result = await blockchainService.extendWithdrawalWindow(p.referenceId!);
    } catch (error) {
      if (error instanceof AppError && /Max extensions/i.test(error.message)) {
        throw new ConflictError("Cannot extend: all extensions allowed by the contract have been used");
      }
      throw error;
    }
    const synced = await this.sync(proposalId, { txHash: result.txHash, events: result.events });
    await this.addEvent(
      proposalId,
      "EXTENDED",
      `${args.actor} extended the window on-chain (${synced.extensionCount} used, tx ${result.txHash}): ${args.reason.trim()}`,
      args.actor,
    );
    return synced;
  }

  /** Call expireDepositProposal / expireWithdrawalProposal for a lapsed proposal, then sync. */
  static async expireOnChain(proposalId: string) {
    const p = await prisma.proposal.findUnique({ where: { id: proposalId } });
    if (!p || p.state !== "PENDING" || !p.referenceId) return null;

    // The window may have been extended or the proposal resolved since the sweep picked it.
    const fresh = await this.sync(proposalId);
    if (fresh.state !== "PENDING") return fresh;
    if (fresh.expiresAt && fresh.expiresAt.getTime() > (await blockchainService.getChainTimestamp()) * 1000) return fresh;

    const result =
      p.type === "DEPOSIT"
        ? await blockchainService.expireDepositProposal(p.referenceId)
        : await blockchainService.expireWithdrawalProposal(p.referenceId);
    return this.sync(proposalId, { txHash: result.txHash, events: result.events });
  }

  /**
   * Reconcile every open proposal with the chain (catching votes cast outside this API)
   * and queue expireXProposal for those whose window has passed on-chain time.
   */
  static async sweepExpired() {
    if (sweeping) return 0;
    sweeping = true;
    let queued = 0;
    try {
      // Submissions that failed or stalled recently may still have reached the chain.
      const stuck = await prisma.proposal.findMany({
        where: { state: { in: ["QUEUED", "FAILED"] }, createdAt: { gte: new Date(Date.now() - 3 * 3600_000) } },
      });
      for (const row of stuck) {
        await this.recoverSubmission(row.id).catch((e) => logger.warn(`DAO sweep: recovery of ${row.id} failed: ${e.message}`));
      }

      await this.backfillHashes().catch((e) => logger.warn(`DAO sweep: hash backfill failed: ${e.message}`));

      const open = await prisma.proposal.findMany({ where: { state: "PENDING" } });
      if (!open.length) return 0;
      const chainNow = (await blockchainService.getChainTimestamp()) * 1000;
      for (const row of open) {
        try {
          const p = await this.sync(row.id);
          if (p.state === "PENDING" && p.expiresAt && p.expiresAt.getTime() <= chainNow) {
            await transactionQueue.add(
              "process-expire",
              { proposalId: p.id },
              { jobId: `expire-${p.id}`, removeOnComplete: true, removeOnFail: true },
            );
            queued++;
          }
        } catch (error: any) {
          logger.error(`DAO sweep: failed to reconcile proposal ${row.id}: ${error.message}`);
        }
      }
      if (queued) logger.info(`DAO sweep: queued ${queued} on-chain expiry transaction(s)`);
    } finally {
      sweeping = false;
    }
    return queued;
  }

  static startSweeper() {
    // Public RPCs allow only a few calls per second; keep the sweeper gentle.
    const intervalMs = Math.max(env.DAO_SWEEP_INTERVAL_SECONDS, 10) * 1000;
    const timer = setInterval(() => {
      this.sweepExpired().catch((error) => logger.error(`DAO sweep crashed: ${error.message}`));
    }, intervalMs);
    timer.unref();
    logger.info(`DAO sweeper running every ${intervalMs / 1000}s (quorum and windows come from the contract)`);
    return timer;
  }
}
