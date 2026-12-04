import { PrismaClient } from '@prisma/client';
import { logger } from '../../utils/logger';
import { ethers } from 'ethers';
import { blockchainService } from '../../blockchain/BlockchainService';
import { kycComplianceService } from '../../blockchain/KYCComplianceService';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';

const prisma = new PrismaClient();

/**
 * Wallet whitelist.
 *
 * No settlement value is minted to, transferred to, or withdrawn from an address
 * that is not ACTIVE here. A client registers the wallet it intends to use; DAO
 * members approve it against whatever KYC the network requires. Approving is what
 * later allows the operator to register the wallet as a partner on-chain - an
 * address that was never approved is never registered, so the chain and this list
 * stay in step.
 *
 * Approval is a real on-chain act: VittaGemsSettlement.registerPartner (TREASURY_ADMIN) and
 * KYCComplianceRegistry.setIdentity (CLAIM_ISSUER_ROLE) with the hash of the real off-chain
 * KYC evidence. The wallet only becomes ACTIVE once both transactions confirm. Revocation
 * calls revokeIdentity and removePartner.
 *
 * Enforced in the API (request time) and again in the worker (just before signing),
 * so a wallet revoked mid-flight cannot slip a queued job through. Callers that are about
 * to move value use assertEligible, which also checks the on-chain partner + KYC state.
 */

const norm = (address: string) => address.trim().toLowerCase();
const isAddress = (address: string) => /^0x[a-fA-F0-9]{40}$/.test((address || '').trim());

export class WalletService {
  /** Reject a malformed address early, before anything is written. */
  static assertValidAddress(address: string) {
    if (!isAddress(address)) throw new ValidationError('address must be a 0x-prefixed 40-character hex address');
  }

  /** A client asks for a wallet to be whitelisted. Idempotent per address. */
  static async request(clientId: string, address: string, label: string, requestedBy = 'client') {
    this.assertValidAddress(address);
    if (!label?.trim()) throw new ValidationError('label is required (what this wallet is used for)');

    const existing = await prisma.whitelistedWallet.findUnique({ where: { address: norm(address) } });
    if (existing) {
      if (existing.clientId && existing.clientId !== clientId) {
        throw new ConflictError('That address is already registered by another client');
      }
      if (existing.status === 'REJECTED' || existing.status === 'REVOKED') {
        // Let a client re-apply after a rejection with a fresh review.
        return prisma.whitelistedWallet.update({
          where: { id: existing.id },
          data: { status: 'PENDING', label: label.trim(), reason: null, decidedBy: null, decidedAt: null },
        });
      }
      return existing;
    }

    const wallet = await prisma.whitelistedWallet.create({
      data: { address: norm(address), label: label.trim(), clientId, requestedBy, status: 'PENDING' },
    });
    logger.info(`Wallet ${wallet.address} submitted for whitelisting by client ${clientId}`);
    return wallet;
  }

  static async listForClient(clientId: string) {
    const rows = await prisma.whitelistedWallet.findMany({
      where: { clientId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(this.serialize);
  }

  static async listForDao(status?: string) {
    const rows = await prisma.whitelistedWallet.findMany({
      where: status ? { status } : {},
      include: { client: { select: { id: true, name: true } } },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    });
    return {
      items: rows.map((r) => ({ ...this.serialize(r), client: r.client })),
      pending: rows.filter((r) => r.status === 'PENDING').length,
    };
  }

  static serialize(w: {
    id: string; address: string; label: string; status: string; reason: string | null;
    decidedBy: string | null; decidedAt: Date | null; onChainRegisteredAt: Date | null; createdAt: Date;
  }) {
    return {
      walletId: w.id,
      address: w.address,
      label: w.label,
      status: w.status,
      reason: w.reason,
      decidedBy: w.decidedBy,
      decidedAt: w.decidedAt,
      registeredOnChainAt: w.onChainRegisteredAt,
      createdAt: w.createdAt,
    };
  }

  /**
   * Approve a PENDING wallet: registerPartner + setIdentity on-chain, then mark ACTIVE.
   * `claimsHash` is the 32-byte hash of the off-chain KYC evidence package the DAO member
   * reviewed; `validUntil` is when that attestation lapses (unix seconds or ISO date).
   */
  static async approve(walletId: string, memberName: string, kyc: { claimsHash?: string; validUntil?: number | string }) {
    const wallet = await prisma.whitelistedWallet.findUnique({ where: { id: walletId } });
    if (!wallet) throw new NotFoundError('Wallet not found');
    if (wallet.status === 'ACTIVE') return this.serialize(wallet);
    if (wallet.status !== 'PENDING') {
      throw new ConflictError(`Only a PENDING wallet can be approved (this one is ${wallet.status})`);
    }

    const claimsHash = (kyc.claimsHash || '').trim();
    if (!/^0x[a-fA-F0-9]{64}$/.test(claimsHash) || /^0x0{64}$/.test(claimsHash)) {
      throw new ValidationError('claimsHash must be the non-zero 32-byte hex hash of the off-chain KYC evidence');
    }
    const validUntil =
      typeof kyc.validUntil === 'number' ? kyc.validUntil : Math.floor(new Date(String(kyc.validUntil ?? '')).getTime() / 1000);
    if (!Number.isFinite(validUntil) || validUntil <= Math.floor(Date.now() / 1000)) {
      throw new ValidationError('validUntil must be a future unix timestamp (seconds) or ISO date');
    }

    const address = ethers.getAddress(wallet.address);
    let registerTxHash: string | undefined;
    if (!(await blockchainService.isPartnerApproved(address))) {
      registerTxHash = (await blockchainService.registerPartner(address, wallet.label)).txHash;
    }
    const kycTxHash = await kycComplianceService.setIdentity(address, validUntil, claimsHash);

    const updated = await prisma.whitelistedWallet.update({
      where: { id: walletId },
      data: {
        status: 'ACTIVE',
        reason: null,
        decidedBy: memberName,
        decidedAt: new Date(),
        onChainRegisteredAt: new Date(),
        kycClaimsHash: claimsHash,
        kycValidUntil: new Date(validUntil * 1000),
        kycTxHash,
        ...(registerTxHash ? { registerTxHash } : {}),
      },
    });
    logger.info(`Wallet ${updated.address} approved by ${memberName}: registerPartner + setIdentity confirmed on-chain`);
    return this.serialize(updated);
  }

  static async reject(walletId: string, memberName: string, reason?: string) {
    if (!reason?.trim()) throw new ValidationError('A reason is required to reject a wallet');
    const wallet = await prisma.whitelistedWallet.findUnique({ where: { id: walletId } });
    if (!wallet) throw new NotFoundError('Wallet not found');
    if (wallet.status !== 'PENDING') {
      throw new ConflictError(`Only a PENDING wallet can be rejected (this one is ${wallet.status})`);
    }
    const updated = await prisma.whitelistedWallet.update({
      where: { id: walletId },
      data: { status: 'REJECTED', reason: reason.trim(), decidedBy: memberName, decidedAt: new Date() },
    });
    logger.info(`Wallet ${updated.address} rejected by ${memberName}`);
    return this.serialize(updated);
  }

  /** Revoke: KYCComplianceRegistry.revokeIdentity and VittaGemsSettlement.removePartner. */
  static async revoke(walletId: string, memberName: string, reason?: string) {
    if (!reason?.trim()) throw new ValidationError('A reason is required to revoke a wallet');
    const wallet = await prisma.whitelistedWallet.findUnique({ where: { id: walletId } });
    if (!wallet) throw new NotFoundError('Wallet not found');
    if (wallet.status !== 'ACTIVE') {
      throw new ConflictError(`Only an ACTIVE wallet can be revoked (this one is ${wallet.status})`);
    }

    const address = ethers.getAddress(wallet.address);
    const hashes: string[] = [await kycComplianceService.revokeIdentity(address)];
    if (await blockchainService.isPartnerApproved(address)) {
      hashes.push((await blockchainService.removePartner(address)).txHash);
    }

    const updated = await prisma.whitelistedWallet.update({
      where: { id: walletId },
      data: {
        status: 'REVOKED',
        reason: reason.trim(),
        decidedBy: memberName,
        decidedAt: new Date(),
        revokeTxHash: hashes[hashes.length - 1],
      },
    });
    logger.info(`Wallet ${updated.address} revoked by ${memberName} (txs ${hashes.join(', ')})`);
    return this.serialize(updated);
  }

  static async find(address: string) {
    if (!address) return null;
    return prisma.whitelistedWallet.findUnique({ where: { address: norm(address) } });
  }

  static async isActive(address: string) {
    return (await this.find(address))?.status === 'ACTIVE';
  }

  /**
   * Throw unless the address may hold settlement value. `role` is used only to
   * word the error, so the caller knows which side of the operation is blocked.
   */
  static async assertActive(address: string, role: string) {
    const wallet = await this.find(address);

    if (!wallet) {
      throw new ForbiddenError(
        `The ${role} wallet ${address} is not whitelisted. Register it with POST /wallets and have the DAO approve it before settling to this address.`,
        'WALLET_NOT_WHITELISTED',
      );
    }
    if (wallet.status !== 'ACTIVE') {
      const detail = wallet.reason ? ` (${wallet.reason})` : '';
      throw new ForbiddenError(
        wallet.status === 'PENDING'
          ? `The ${role} wallet ${address} is still awaiting DAO whitelist approval.`
          : `The ${role} wallet ${address} is ${wallet.status}${detail} and cannot hold settlement value.`,
        'WALLET_NOT_WHITELISTED',
      );
    }
  }

  /**
   * assertActive plus the real on-chain gate: approvedPartners(address), kycRegistry.isVerified(address)
   * and not frozen. Use before submitting any mint / transfer / withdrawal.
   */
  static async assertEligible(address: string, role: string) {
    this.assertValidAddress(address);
    await this.assertActive(address, role);
    await blockchainService.assertPartnerEligible(address, role);
  }
}
