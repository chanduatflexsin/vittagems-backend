import { ethers } from "ethers";
import { env } from "../config/env";
import { AppError } from "../utils/errors";
import { logger } from "../utils/logger";
import { KYC_REGISTRY_ABI } from "./abi";
import { chainError, getProvider, txOverrides } from "./chain";
import { ResilientNonceSigner } from "./ResilientNonceSigner";

export interface KycIdentity {
  validUntil: string;
  claimsHash: string;
  isVerified: boolean;
}

/**
 * Real KYCComplianceRegistry client (CLAIM_ISSUER_ROLE writes, public reads).
 * `claimsHash` is always the hash of real off-chain KYC evidence supplied by the
 * caller; this service never fabricates one.
 */
export class KYCComplianceService {
  private readonly provider = getProvider();
  private readonly issuer = new ethers.Wallet(
    env.KYC_ISSUER_PRIVATE_KEY || env.BLOCKCHAIN_PRIVATE_KEY,
    this.provider,
  );
  private readonly reader = new ethers.Contract(env.KYC_REGISTRY_ADDRESS, KYC_REGISTRY_ABI, this.provider);
  private readonly writer = new ethers.Contract(
    env.KYC_REGISTRY_ADDRESS,
    KYC_REGISTRY_ABI,
    new ResilientNonceSigner(this.issuer),
  );

  get issuerAddress(): string {
    return this.issuer.address;
  }

  async preflightWarnings(): Promise<string[]> {
    try {
      const role: string = await this.reader.CLAIM_ISSUER_ROLE();
      if (!(await this.reader.hasRole(role, this.issuer.address))) {
        return [`KYC issuer ${this.issuer.address} lacks CLAIM_ISSUER_ROLE on ${env.KYC_REGISTRY_ADDRESS} (setIdentity/revokeIdentity will revert)`];
      }
      return [];
    } catch (error: any) {
      return [`could not check CLAIM_ISSUER_ROLE: ${error.shortMessage || error.message}`];
    }
  }

  async isVerified(account: string): Promise<boolean> {
    try {
      return await this.reader.isVerified(account);
    } catch (error) {
      throw this.operationError("read verification", error);
    }
  }

  async getIdentity(account: string): Promise<KycIdentity> {
    try {
      const [identity, isVerified] = await Promise.all([
        this.reader.identities(account),
        this.reader.isVerified(account),
      ]);
      return {
        validUntil: BigInt(identity.validUntil).toString(),
        claimsHash: identity.claimsHash,
        isVerified,
      };
    } catch (error) {
      throw this.operationError("read identity", error);
    }
  }

  async setIdentity(account: string, validUntil: number, claimsHash: string): Promise<string> {
    try {
      await this.assertIssuerRole();
      await this.writer.setIdentity.staticCall(account, BigInt(validUntil), claimsHash);
      const tx = await this.writer.setIdentity(account, BigInt(validUntil), claimsHash, await txOverrides(this.provider));
      const receipt = await tx.wait();
      if (receipt?.status !== 1) throw new Error("transaction reverted");
      logger.info(`KYC identity set for ${account} in block ${receipt.blockNumber}`);
      return tx.hash;
    } catch (error) {
      throw this.operationError("set identity", error);
    }
  }

  async revokeIdentity(account: string): Promise<string> {
    try {
      await this.assertIssuerRole();
      await this.writer.revokeIdentity.staticCall(account);
      const tx = await this.writer.revokeIdentity(account, await txOverrides(this.provider));
      const receipt = await tx.wait();
      if (receipt?.status !== 1) throw new Error("transaction reverted");
      logger.info(`KYC identity revoked for ${account} in block ${receipt.blockNumber}`);
      return tx.hash;
    } catch (error) {
      throw this.operationError("revoke identity", error);
    }
  }

  private async assertIssuerRole(): Promise<void> {
    const role: string = await this.reader.CLAIM_ISSUER_ROLE();
    if (!(await this.reader.hasRole(role, this.issuer.address))) {
      throw new AppError(
        `KYC issuer ${this.issuer.address} does not hold CLAIM_ISSUER_ROLE; grant the role on the registry contract`,
        403,
        "KYC_ISSUER_ROLE_REQUIRED",
      );
    }
  }

  private operationError(operation: string, error: unknown): AppError {
    if (error instanceof AppError) return error;
    return chainError(`KYC ${operation}`, error, "KYC_TRANSACTION_FAILED");
  }
}

export const kycComplianceService = new KYCComplianceService();
