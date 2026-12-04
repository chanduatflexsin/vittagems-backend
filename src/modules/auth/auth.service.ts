import crypto from 'crypto';
import { ethers } from 'ethers';
import { PrismaClient } from '@prisma/client';
import { blockchainService } from '../../blockchain/BlockchainService';
import { ForbiddenError, UnauthorizedError, ValidationError, ConflictError } from '../../utils/errors';
import { Role, signSession, SESSION_TTL_SECONDS } from '../../middleware/session';
import { ClientService } from '../clients/client.service';
import { WalletService } from '../wallets/wallet.service';

const prisma = new PrismaClient();

/** Every scope a wallet-authenticated client holds. */
export const CLIENT_SCOPES = ['MINT', 'TRANSFER', 'WITHDRAW', 'WITHDRAW_STATUS', 'TRANSACTION_READ'];

const NONCE_TTL_MS = 5 * 60_000;
const pending = new Map<string, { message: string; expires: number }>();

const norm = (a: string) => a.toLowerCase();

function checksum(address: string) {
  if (!address || !ethers.isAddress(address)) throw new ValidationError('A valid wallet address is required');
  return ethers.getAddress(address);
}

/**
 * Sign-in with an Ethereum wallet (EIP-191 personal_sign). The server issues a one-time
 * message, the wallet signs it, and the recovered address is the identity. What the address
 * may do is decided from real state: on-chain roles (admin, DAO) and the DAO's whitelist (client).
 */
export class AuthService {
  static issueNonce(address: string) {
    const addr = checksum(address);
    const message =
      `VittaGems sign-in\n\nAddress: ${addr}\nNonce: ${crypto.randomBytes(16).toString('hex')}\nIssued: ${new Date().toISOString()}`;
    pending.set(norm(addr), { message, expires: Date.now() + NONCE_TTL_MS });
    return { address: addr, message };
  }

  /** Verify a signature over the outstanding message for `address` (single use). */
  static consume(address: string, signature: string): string {
    const addr = checksum(address);
    const entry = pending.get(norm(addr));
    pending.delete(norm(addr));
    if (!entry || entry.expires < Date.now()) {
      throw new UnauthorizedError('The sign-in message expired. Request a new one.', 'NONCE_EXPIRED');
    }
    let recovered: string;
    try {
      recovered = ethers.verifyMessage(entry.message, signature);
    } catch {
      throw new UnauthorizedError('Invalid signature', 'BAD_SIGNATURE');
    }
    if (norm(recovered) !== norm(addr)) throw new UnauthorizedError('Signature does not match the wallet address', 'BAD_SIGNATURE');
    return addr;
  }

  static async login(address: string, signature: string, role: Role) {
    if (!['ADMIN', 'DAO', 'CLIENT'].includes(role)) throw new ValidationError('role must be ADMIN, DAO or CLIENT');
    const addr = AuthService.consume(address, signature);

    let subjectId: string | undefined;
    let profile: Record<string, unknown> = {};

    if (role === 'ADMIN') {
      if (!(await blockchainService.isDefaultAdmin(addr))) {
        throw new ForbiddenError(
          `${addr} does not hold DEFAULT_ADMIN_ROLE on the settlement contract, so it cannot administer DAO members. Connect the contract admin (deployer) wallet.`,
          'NOT_ADMIN',
        );
      }
      profile = { name: 'Contract admin' };
    } else if (role === 'DAO') {
      const member = await prisma.daoMember.findUnique({ where: { walletAddress: addr } });
      if (!member || !member.isActive) {
        throw new ForbiddenError(
          `${addr} is not a registered DAO member. An admin must add this wallet in the Admin portal first.`,
          'NOT_DAO_MEMBER',
        );
      }
      if (!(await blockchainService.hasRole('DAO_MEMBER', addr))) {
        throw new ForbiddenError(`${addr} is registered but does not hold DAO_MEMBER on-chain (role revoked?).`, 'NOT_DAO_MEMBER_ONCHAIN');
      }
      subjectId = member.id;
      profile = { memberId: member.id, name: member.name };
    } else {
      const wallet = await prisma.whitelistedWallet.findUnique({ where: { address: norm(addr) }, include: { client: true } });
      if (!wallet || !wallet.client) {
        throw new ForbiddenError(`${addr} is not onboarded. Register this wallet in the Client portal first.`, 'NOT_ONBOARDED');
      }
      if (wallet.status !== 'ACTIVE') {
        throw new ForbiddenError(
          wallet.status === 'PENDING'
            ? 'Your wallet is still waiting for DAO whitelisting. You can sign in once a DAO member approves it.'
            : `Your wallet is ${wallet.status}${wallet.reason ? ` (${wallet.reason})` : ''}.`,
          'WALLET_NOT_ACTIVE',
        );
      }
      if (!wallet.client.isActive) throw new ForbiddenError('Client account is suspended');
      subjectId = wallet.client.id;
      profile = { clientId: wallet.client.id, name: wallet.client.name };
    }

    return {
      token: signSession({ role, address: addr, subjectId }),
      expiresIn: SESSION_TTL_SECONDS,
      role,
      address: addr,
      profile,
    };
  }

  // ── Client onboarding (before the wallet can sign in) ────────────

  /**
   * Register a company and its settlement wallet. The wallet signs the sign-in message to prove
   * ownership; it is created PENDING and becomes usable only after a DAO member whitelists it
   * (registerPartner + setIdentity on-chain).
   */
  static async registerClient(name: string, address: string, signature: string) {
    if (!name?.trim()) throw new ValidationError('Company name is required');
    const addr = AuthService.consume(address, signature);

    const existing = await prisma.whitelistedWallet.findUnique({ where: { address: norm(addr) } });
    if (existing) {
      if (existing.clientId && ['REJECTED', 'REVOKED'].includes(existing.status)) {
        await WalletService.request(existing.clientId, addr, existing.label, name.trim());
        return AuthService.onboardingStatus(addr);
      }
      throw new ConflictError('This wallet is already registered. Check its onboarding status or sign in.');
    }
    await ClientService.registerClient(name.trim(), CLIENT_SCOPES, addr);
    return AuthService.onboardingStatus(addr);
  }

  /** Public: where a wallet is in the onboarding pipeline. */
  static async onboardingStatus(address: string) {
    const addr = checksum(address);
    const wallet = await prisma.whitelistedWallet.findUnique({ where: { address: norm(addr) }, include: { client: { select: { id: true, name: true } } } });
    if (!wallet) return { address: addr, registered: false, status: 'NOT_REGISTERED' as const };
    return {
      address: addr,
      registered: true,
      status: wallet.status as 'PENDING' | 'ACTIVE' | 'REJECTED' | 'REVOKED',
      companyName: wallet.client?.name ?? null,
      reason: wallet.reason,
      decidedBy: wallet.decidedBy,
      decidedAt: wallet.decidedAt,
      registeredAt: wallet.createdAt,
      onChain: {
        registerTxHash: wallet.registerTxHash,
        kycTxHash: wallet.kycTxHash,
        kycValidUntil: wallet.kycValidUntil,
        kycClaimsHash: wallet.kycClaimsHash,
      },
    };
  }
}
