import { ethers } from "ethers";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { AppError, ForbiddenError } from "../utils/errors";
import { kycComplianceService } from "./KYCComplianceService";
import { ResilientNonceSigner } from "./ResilientNonceSigner";
import {
  SETTLEMENT_ABI,
  SETTLEMENT_STATUS,
  PROPOSAL_STATUS,
  SettlementStatusName,
  ProposalStatusName,
} from "./abi";
import { chainError, getProvider, revertReason, txOverrides } from "./chain";

export { ResilientNonceSigner, SETTLEMENT_STATUS, PROPOSAL_STATUS };
export type { SettlementStatusName, ProposalStatusName };

export interface ParsedEvent {
  name: string;
  args: Record<string, any>;
}

/** A confirmed transaction: hash, block and the VittaGemsSettlement events it emitted. */
export interface TxResult {
  txHash: string;
  blockNumber: number;
  events: ParsedEvent[];
}

export interface OnChainSettlement {
  referenceId: string;
  partner: string;
  amount: bigint;
  status: SettlementStatusName;
  createdAt: bigint;
  updatedAt: bigint;
  corridor: string;
  bankReference: string;
  proofHash: string;
  exists: boolean;
}

export interface OnChainDepositProposal {
  referenceId: string;
  partner: string;
  amount: bigint;
  corridor: string;
  bankReference: string;
  proofHash: string;
  approvals: number;
  rejections: number;
  expiresAt: Date;
  status: ProposalStatusName;
  exists: boolean;
}

export interface OnChainWithdrawalProposal {
  referenceId: string;
  partner: string;
  amount: bigint;
  payoutBankReference: string;
  payoutProofHash: string;
  payoutProofSubmitted: boolean;
  approvals: number;
  rejections: number;
  expiresAt: Date;
  extensionsUsed: number;
  previousStatus: SettlementStatusName;
  status: ProposalStatusName;
  exists: boolean;
}

export interface DaoChainConfig {
  quorum: number;
  depositWindowSeconds: number;
  withdrawalWindowSeconds: number;
  extensionSeconds: number;
  maxExtensions: number;
}

/**
 * Bridges the backend to the deployed VittaGemsSettlement contract on a standard
 * EVM network. Every method here is a real JSON-RPC read or a real signed
 * transaction; there is no simulated mode.
 *
 * Roles used by the operator wallet (BLOCKCHAIN_PRIVATE_KEY):
 *   TREASURY_ADMIN   registerPartner / removePartner, withdrawal admin calls
 *   SETTLEMENT_AGENT transfer (self-granted by DEFAULT_ADMIN on first use)
 * DAO votes are signed by each DAO member's own DAO_MEMBER wallet, never by the operator.
 */
export class BlockchainService {
  private readonly provider = getProvider();
  private readonly wallet = new ethers.Wallet(env.BLOCKCHAIN_PRIVATE_KEY, this.provider);
  private readonly decimals = env.SETTLEMENT_TOKEN_DECIMALS;
  private readonly contract = new ethers.Contract(
    env.VITTAGEM_CONTRACT_ADDRESS,
    SETTLEMENT_ABI,
    new ResilientNonceSigner(this.wallet),
  );
  private readonly reader = new ethers.Contract(
    env.VITTAGEM_CONTRACT_ADDRESS,
    SETTLEMENT_ABI,
    this.provider,
  );
  private cache = new Map<string, { exp: number; v?: unknown; p?: Promise<unknown> }>();

  /** Short-lived read cache with in-flight de-duplication; cleared by every write. */
  private cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && hit.exp > Date.now()) return (hit.p ?? Promise.resolve(hit.v)) as Promise<T>;
    const p = fn().then(
      (v) => { this.cache.set(key, { exp: Date.now() + ttlMs, v }); return v; },
      (e) => { this.cache.delete(key); throw e; },
    );
    this.cache.set(key, { exp: Date.now() + ttlMs, p });
    return p;
  }

  /** Event lookups go to LOGS_RPC_URL when set; the main RPC may not serve eth_getLogs. */
  private readonly logReader: ethers.Contract = env.LOGS_RPC_URL
    ? new ethers.Contract(
        env.VITTAGEM_CONTRACT_ADDRESS,
        SETTLEMENT_ABI,
        new ethers.JsonRpcProvider(env.LOGS_RPC_URL, ethers.Network.from(BigInt(env.CHAIN_ID)), { staticNetwork: ethers.Network.from(BigInt(env.CHAIN_ID)), batchMaxCount: 1 }),
      )
    : this.reader;
  /** eth_getLogs is blocked or throttled on some public RPCs; stop trying for a while once it is refused. */
  private logsDisabledUntil = 0;
  private rolesEnsured = false;
  private roleSetupPromise: Promise<void> | null = null;

  get signerAddress(): string {
    return this.wallet.address;
  }

  toUnits(amount: string): bigint {
    return ethers.parseUnits(amount, this.decimals);
  }

  fromUnits(amount: bigint): string {
    return ethers.formatUnits(amount, this.decimals);
  }

  // ── Startup preflight ─────────────────────────────────────────

  /**
   * Fail fast when the chain or contracts are misconfigured:
   *  1. RPC reachable and reporting CHAIN_ID
   *  2. bytecode at VITTAGEM_CONTRACT_ADDRESS and KYC_REGISTRY_ADDRESS
   *  3. VittaGemsSettlement.kycRegistry() == KYC_REGISTRY_ADDRESS
   * Role gaps are logged as warnings (operations needing them are rejected by the contract).
   */
  async preflight(): Promise<void> {
    let onChainId: number;
    try {
      onChainId = Number((await this.provider.getNetwork()).chainId);
      await this.provider.getBlockNumber();
    } catch (error: any) {
      throw new AppError(
        `Cannot reach the EVM RPC at ${env.RPC_URL}: ${error.shortMessage || error.message}`,
        503,
        "CHAIN_UNREACHABLE",
      );
    }
    if (onChainId !== env.CHAIN_ID) {
      throw new AppError(
        `Chain id mismatch: the RPC reports ${onChainId} but CHAIN_ID is ${env.CHAIN_ID}`,
        500,
        "CHAIN_ID_MISMATCH",
      );
    }

    const [settlementCode, kycCode] = await Promise.all([
      this.provider.getCode(env.VITTAGEM_CONTRACT_ADDRESS),
      this.provider.getCode(env.KYC_REGISTRY_ADDRESS),
    ]);
    if (settlementCode === "0x") {
      throw new AppError(
        `No contract bytecode at VITTAGEM_CONTRACT_ADDRESS ${env.VITTAGEM_CONTRACT_ADDRESS} on chain ${onChainId}`,
        500,
        "SETTLEMENT_CONTRACT_MISSING",
      );
    }
    if (kycCode === "0x") {
      throw new AppError(
        `No contract bytecode at KYC_REGISTRY_ADDRESS ${env.KYC_REGISTRY_ADDRESS} on chain ${onChainId}`,
        500,
        "KYC_REGISTRY_MISSING",
      );
    }

    const linked: string = await this.reader.kycRegistry();
    if (linked.toLowerCase() !== env.KYC_REGISTRY_ADDRESS.toLowerCase()) {
      throw new AppError(
        `VittaGemsSettlement.kycRegistry() is ${linked}, but KYC_REGISTRY_ADDRESS is ${env.KYC_REGISTRY_ADDRESS}. ` +
          "Call setKYCRegistry on the settlement contract or fix the configuration.",
        500,
        "KYC_REGISTRY_MISMATCH",
      );
    }

    const warnings: string[] = [];
    if (!(await this.hasRole("TREASURY_ADMIN", this.wallet.address))) {
      warnings.push(`operator ${this.wallet.address} lacks TREASURY_ADMIN (registerPartner/withdrawal calls will revert)`);
    }
    if (!(await this.hasRole("SETTLEMENT_AGENT", this.wallet.address))) {
      warnings.push(`operator lacks SETTLEMENT_AGENT (it will be self-granted on first use if it is DEFAULT_ADMIN)`);
    }
    for (const w of await kycComplianceService.preflightWarnings()) warnings.push(w);
    for (const w of warnings) logger.warn(`Blockchain preflight: ${w}`);

    logger.info(
      `Blockchain preflight OK - chain ${onChainId} via ${env.RPC_URL}, settlement ${env.VITTAGEM_CONTRACT_ADDRESS}, ` +
        `kycRegistry ${env.KYC_REGISTRY_ADDRESS}, operator ${this.wallet.address}`,
    );
  }

  // ── Roles ─────────────────────────────────────────────────────

  async hasRole(role: "TREASURY_ADMIN" | "SETTLEMENT_AGENT" | "COMPLIANCE_OPERATOR" | "DAO_MEMBER" | "PARTNER", account: string): Promise<boolean> {
    return this.cached(`role:${role}:${account.toLowerCase()}`, 30_000, async () => {
      const roleHash: string = await this.reader[role]();
      return this.reader.hasRole(roleHash, account);
    });
  }

  /** DEFAULT_ADMIN_ROLE holder: the only role that can assignRole / removeRole. */
  async isDefaultAdmin(account: string): Promise<boolean> {
    return this.cached(`admin:${account.toLowerCase()}`, 30_000, () => this.reader.hasRole(ethers.ZeroHash, account));
  }

  async getRoleHash(role: "TREASURY_ADMIN" | "SETTLEMENT_AGENT" | "COMPLIANCE_OPERATOR" | "DAO_MEMBER" | "PARTNER"): Promise<string> {
    return this.cached(`rolehash:${role}`, 3_600_000, () => this.reader[role]());
  }

  /** Grant the operator SETTLEMENT_AGENT (needs DEFAULT_ADMIN). Idempotent, once per process. */
  async ensureOperatorRoles(): Promise<void> {
    if (this.rolesEnsured) return;
    if (this.roleSetupPromise) return this.roleSetupPromise;
    this.roleSetupPromise = (async () => {
      try {
        if (!(await this.hasRole("SETTLEMENT_AGENT", this.wallet.address))) {
          logger.info(`Granting SETTLEMENT_AGENT to operator ${this.wallet.address}`);
          const role: string = await this.reader.SETTLEMENT_AGENT();
          await this.send("assignRole(SETTLEMENT_AGENT)", "assignRole", [role, this.wallet.address]);
        }
        this.rolesEnsured = true;
      } catch (error: any) {
        throw new AppError(
          `Unable to configure the operator's SETTLEMENT_AGENT role: ${revertReason(error)}`,
          500,
          "BLOCKCHAIN_ROLE_SETUP_FAILED",
        );
      } finally {
        this.roleSetupPromise = null;
      }
    })();
    return this.roleSetupPromise;
  }

  // ── Partner state & KYC gate ──────────────────────────────────

  async isPartnerApproved(address: string): Promise<boolean> {
    return this.reader.approvedPartners(address);
  }

  async isFrozen(address: string): Promise<boolean> {
    return this.reader.frozenAccounts(address);
  }

  /**
   * Real on-chain eligibility check used before any mint / transfer / withdrawal is
   * submitted: approvedPartners(address) && kycRegistry.isVerified(address) && !frozen.
   */
  async assertPartnerEligible(address: string, role = "partner"): Promise<void> {
    const [approved, frozen, verified] = await Promise.all([
      this.isPartnerApproved(address),
      this.isFrozen(address),
      kycComplianceService.isVerified(address),
    ]);
    if (!approved) {
      throw new ForbiddenError(
        `The ${role} wallet ${address} is not an approved partner on-chain (registerPartner has not been executed).`,
        "PARTNER_NOT_APPROVED_ONCHAIN",
      );
    }
    if (frozen) {
      throw new ForbiddenError(`The ${role} wallet ${address} is frozen on-chain.`, "ACCOUNT_FROZEN");
    }
    if (!verified) {
      throw new ForbiddenError(
        `The ${role} wallet ${address} has no valid KYC attestation on the KYC registry (isVerified is false or expired).`,
        "KYC_VERIFICATION_REQUIRED",
      );
    }
  }

  // ── Transactions ──────────────────────────────────────────────

  /**
   * Execute `fn` on the contract: dry-run first (so a revert surfaces its `require`
   * message without spending gas), then broadcast, wait for the receipt and parse events.
   * `contract` defaults to the operator-signed instance; DAO votes pass a member-signed one.
   */
  private async send(
    op: string,
    fn: string,
    args: unknown[],
    contract: ethers.Contract = this.contract,
  ): Promise<TxResult> {
    try {
      await contract.getFunction(fn).staticCall(...args);
      const tx = await contract.getFunction(fn)(...args, await txOverrides(this.provider));
      // Poll for the receipt ourselves: public RPCs rate-limit, and a transient 429 must not turn a
      // transaction that is already broadcast into a reported failure.
      const receipt = await this.waitForReceipt(tx.hash);
      if (!receipt || receipt.status !== 1) {
        throw new Error(`transaction ${tx.hash} reverted`);
      }
      this.cache.clear(); // chain state changed
      logger.info(`${op} confirmed in block ${receipt.blockNumber} (tx ${tx.hash})`);
      return {
        txHash: tx.hash,
        blockNumber: receipt.blockNumber,
        events: this.parseEvents(receipt.logs),
      };
    } catch (error: any) {
      throw chainError(op, error);
    }
  }

  /** Wait for a mined receipt, tolerating RPC errors and rate limits (backs off, gives up after ~4 min). */
  private async waitForReceipt(hash: string) {
    const deadline = Date.now() + 240_000;
    let delay = 2500;
    while (Date.now() < deadline) {
      try {
        const receipt = await this.provider.getTransactionReceipt(hash);
        if (receipt) return receipt;
      } catch (error: any) {
        logger.warn(`Receipt lookup for ${hash} failed (${String(error?.shortMessage || error?.message).slice(0, 80)}); retrying`);
        delay = Math.min(delay * 1.5, 10_000);
      }
      await new Promise((r) => setTimeout(r, delay));
    }
    throw new Error(`Timed out waiting for transaction ${hash} to be mined`);
  }

  /** Decode the settlement contract's events from receipt logs. */
  parseEvents(logs: ReadonlyArray<{ topics: ReadonlyArray<string>; data: string; address?: string }>): ParsedEvent[] {
    const out: ParsedEvent[] = [];
    for (const log of logs) {
      if (log.address && log.address.toLowerCase() !== env.VITTAGEM_CONTRACT_ADDRESS.toLowerCase()) continue;
      try {
        const parsed = this.reader.interface.parseLog({ topics: [...log.topics], data: log.data });
        if (!parsed) continue;
        const args: Record<string, any> = {};
        parsed.fragment.inputs.forEach((input, i) => {
          args[input.name] = parsed.args[i];
        });
        out.push({ name: parsed.name, args });
      } catch {
        /* a log from another contract */
      }
    }
    return out;
  }

  /** Member-signed contract instance for DAO voting. */
  private asSigner(signer: ethers.Signer): ethers.Contract {
    return this.contract.connect(signer) as ethers.Contract;
  }

  registerPartner(partner: string, name: string) {
    return this.send("registerPartner", "registerPartner", [partner, name]);
  }

  removePartner(partner: string) {
    return this.send("removePartner", "removePartner", [partner]);
  }

  submitDepositProposal(a: {
    referenceId: string;
    partnerAddress: string;
    amount: string;
    corridor: string;
    bankReference: string;
    proofHash: string;
  }) {
    logger.info(`SUBMIT DEPOSIT PROPOSAL ${a.amount} -> ${a.partnerAddress} (ref=${a.referenceId})`);
    return this.send("submitDepositProposal", "submitDepositProposal", [
      a.referenceId,
      a.partnerAddress,
      this.toUnits(a.amount),
      a.corridor,
      a.bankReference,
      a.proofHash,
    ]);
  }

  voteOnDeposit(signer: ethers.Signer, referenceId: string, approve: boolean, comment: string) {
    return this.send("voteOnDeposit", "voteOnDeposit", [referenceId, approve, comment], this.asSigner(signer));
  }

  expireDepositProposal(referenceId: string) {
    return this.send("expireDepositProposal", "expireDepositProposal", [referenceId]);
  }

  transfer(referenceId: string, to: string, amount: string) {
    logger.info(`TRANSFER ref=${referenceId} -> ${to} amount=${amount}`);
    return this.send("transfer", "transfer", [referenceId, to, this.toUnits(amount)]);
  }

  requestWithdrawal(referenceId: string, windowSeconds = 0) {
    return this.send("requestWithdrawal", "requestWithdrawal", [referenceId, BigInt(windowSeconds)]);
  }

  submitWithdrawalPayoutProof(referenceId: string, payoutBankReference: string, payoutProofHash: string) {
    return this.send("submitWithdrawalPayoutProof", "submitWithdrawalPayoutProof", [
      referenceId,
      payoutBankReference,
      payoutProofHash,
    ]);
  }

  extendWithdrawalWindow(referenceId: string) {
    return this.send("extendWithdrawalWindow", "extendWithdrawalWindow", [referenceId]);
  }

  voteOnWithdrawal(signer: ethers.Signer, referenceId: string, approve: boolean, comment: string) {
    return this.send("voteOnWithdrawal", "voteOnWithdrawal", [referenceId, approve, comment], this.asSigner(signer));
  }

  expireWithdrawalProposal(referenceId: string) {
    return this.send("expireWithdrawalProposal", "expireWithdrawalProposal", [referenceId]);
  }

  // ── Reads ─────────────────────────────────────────────────────

  async getSettlement(referenceId: string): Promise<OnChainSettlement> {
    const s = await this.cached(`settlement:${referenceId}`, 4_000, () => this.reader.getSettlement(referenceId));
    return {
      referenceId: s.referenceId,
      partner: s.partner,
      amount: s.amount,
      status: SETTLEMENT_STATUS[Number(s.status)],
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      corridor: s.corridor,
      bankReference: s.bankReference,
      proofHash: s.proofHash,
      exists: s.createdAt > 0n,
    };
  }

  async getDepositProposal(referenceId: string): Promise<OnChainDepositProposal> {
    const p = await this.reader.getDepositProposal(referenceId);
    const status = PROPOSAL_STATUS[Number(p.status)];
    return {
      referenceId: p.referenceId,
      partner: p.partner,
      amount: p.amount,
      corridor: p.corridor,
      bankReference: p.bankReference,
      proofHash: p.proofHash,
      approvals: Number(p.approvals),
      rejections: Number(p.rejections),
      expiresAt: new Date(Number(p.expiresAt) * 1000),
      status,
      exists: status !== "NONE",
    };
  }

  async getWithdrawalProposal(referenceId: string): Promise<OnChainWithdrawalProposal> {
    const p = await this.reader.getWithdrawalProposal(referenceId);
    const status = PROPOSAL_STATUS[Number(p.status)];
    return {
      referenceId: p.referenceId,
      partner: p.partner,
      amount: p.amount,
      payoutBankReference: p.payoutBankReference,
      payoutProofHash: p.payoutProofHash,
      payoutProofSubmitted: p.payoutProofSubmitted,
      approvals: Number(p.approvals),
      rejections: Number(p.rejections),
      expiresAt: new Date(Number(p.expiresAt) * 1000),
      extensionsUsed: Number(p.extensionsUsed),
      previousStatus: SETTLEMENT_STATUS[Number(p.previousStatus)],
      status,
      exists: status !== "NONE",
    };
  }

  async getDaoConfig(): Promise<DaoChainConfig> {
    return this.cached("daoconfig", 30_000, () => this.readDaoConfig());
  }

  private async readDaoConfig(): Promise<DaoChainConfig> {
    const [quorum, dw, ww, ext, max] = await Promise.all([
      this.reader.daoQuorum(),
      this.reader.depositVotingWindow(),
      this.reader.withdrawalVotingWindow(),
      this.reader.withdrawalExtensionDuration(),
      this.reader.maxWithdrawalExtensions(),
    ]);
    return {
      quorum: Number(quorum),
      depositWindowSeconds: Number(dw),
      withdrawalWindowSeconds: Number(ww),
      extensionSeconds: Number(ext),
      maxExtensions: Number(max),
    };
  }

  async getOutstandingBalance(address: string): Promise<bigint> {
    return this.reader.getOutstandingBalance(address);
  }

  /** The chain's clock: what the contract compares expiries against. */
  async getChainTimestamp(): Promise<number> {
    return this.cached("chaintime", 5_000, () => this.readChainTimestamp());
  }

  private async readChainTimestamp(): Promise<number> {
    const block = await this.provider.getBlock("latest");
    return block?.timestamp ?? Math.floor(Date.now() / 1000);
  }

  /**
   * Find the transaction that emitted `eventName` for a reference. Used to record the
   * hash of a terminal vote that was cast outside this API (e.g. directly on-chain).
   */
  async findEventTx(eventName: string, referenceId: string): Promise<string | null> {
    // Retried: public RPCs rate-limit eth_getLogs, and a miss here would leave a confirmed
    // mint / burn without its transaction hash.
    if (Date.now() < this.logsDisabledUntil) return null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const filter = this.logReader.filters[eventName](referenceId);
        const latest = await (this.logReader.runner!.provider as ethers.Provider).getBlockNumber();
        // Newest first in bounded windows: public RPCs cap the range of an eth_getLogs query.
        for (let to = latest, i = 0; i < 6 && to > 0; i++, to -= 5000) {
          const logs = await this.logReader.queryFilter(filter, Math.max(to - 4999, 0), to);
          if (logs.length) return logs[logs.length - 1].transactionHash;
        }
        return null;
      } catch (error: any) {
        const msg = String(error.shortMessage || error.message);
        logger.warn(`Could not look up ${eventName} for ${referenceId} (attempt ${attempt}): ${msg.slice(0, 100)}`);
        if (/403|forbidden|not allowed|-32601|method not found/i.test(msg)) {
          logger.warn('This RPC does not serve eth_getLogs; transaction hashes will be read from vote receipts instead. Use an RPC with log access (Alchemy/Infura) for full coverage.');
          this.logsDisabledUntil = Date.now() + 10 * 60_000;
          return null;
        }
        if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    return null;
  }

  /** The mined receipt of a transaction (null while pending), as needed to verify a browser-signed vote. */
  async getReceipt(txHash: string) {
    let receipt: ethers.TransactionReceipt | null;
    try {
      receipt = await this.provider.getTransactionReceipt(txHash);
    } catch (error: any) {
      // Public RPCs refuse receipts older than ~128 blocks; the log RPC keeps history.
      const reader = env.LOGS_RPC_URL ? (this.logReader.runner!.provider as ethers.Provider) : null;
      if (!reader) throw error;
      receipt = await reader.getTransactionReceipt(txHash);
    }
    return receipt ? { status: receipt.status, to: receipt.to, from: receipt.from, logs: receipt.logs } : null;
  }

  async getTransactionStatus(txHash: string): Promise<"PENDING" | "CONFIRMED" | "FAILED"> {
    try {
      const receipt = await this.provider.getTransactionReceipt(txHash);
      if (!receipt) return "PENDING";
      return receipt.status === 1 ? "CONFIRMED" : "FAILED";
    } catch (error: any) {
      logger.error(`Failed to read receipt for ${txHash}`, error);
      return "PENDING";
    }
  }
}

export const blockchainService = new BlockchainService();
