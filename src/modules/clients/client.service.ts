import { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import { env } from '../../config/env';
import { NotFoundError } from '../../utils/errors';
import { WalletService } from '../wallets/wallet.service';
import { blockchainService } from '../../blockchain/BlockchainService';
import { DaoService } from '../dao/dao.service';

const prisma = new PrismaClient();

export class ClientService {
  /**
   * Generates a new API Key for a client.
   * Only the raw key is returned once. The DB stores a hash.
   */
  static generateApiKey(prefix = 'vg_live_'): { rawKey: string; keyHash: string } {
    const randomBytes = crypto.randomBytes(32).toString('hex');
    const rawKey = `${prefix}${randomBytes}`;
    const keyHash = crypto
      .createHmac('sha256', env.API_KEY_SECRET)
      .update(rawKey)
      .digest('hex');

    return { rawKey, keyHash };
  }

  static async registerClient(name: string, requestedPermissions: string[], blockchainAddress?: string) {
    // In a real system, this is an internal admin action.
    // Validate the wallet first: registering the client and then failing on the
    // address would leave a client behind with no usable wallet.
    if (blockchainAddress) WalletService.assertValidAddress(blockchainAddress);

    const { rawKey, keyHash } = this.generateApiKey();

    const client = await prisma.client.create({
      data: {
        name,
        ApiKeys: {
          create: {
            name: 'Default Key',
            keyHash,
            Permissions: {
              create: requestedPermissions.map(scope => ({ scope }))
            }
          }
        },
        BlockchainAccounts: blockchainAddress ? {
          create: { address: blockchainAddress }
        } : undefined
      }
    });

    // The wallet is registered but NOT usable yet: the DAO must whitelist it
    // before anything can be minted to or withdrawn from it.
    let wallet = null;
    if (blockchainAddress) {
      wallet = WalletService.serialize(
        await WalletService.request(client.id, blockchainAddress, `${name} settlement wallet`, name),
      );
    }

    return {
      clientId: client.id,
      name: client.name,
      apiKey: rawKey, // IMPORTANT: The user must save this!
      permissions: requestedPermissions,
      blockchainAddress,
      wallet,
    };
  }

  static async getClientDetails(clientId: string) {
    const client = await prisma.client.findUnique({
      where: { id: clientId },
      include: {
        BlockchainAccounts: true,
        ApiKeys: {
          select: {
            id: true,
            name: true,
            isActive: true,
            lastUsedAt: true,
            Permissions: true,
          }
        }
      }
    });

    if (!client) throw new NotFoundError('Client not found');

    return client;
  }

  /**
   * Everything the client portal shows in one read: wallets, deposits and withdrawals with their
   * DAO proposals, transactions, and the client's real on-chain settlements.
   */
  static async overview(clientId: string) {
    const [client, wallets, deposits, withdrawals, transactions, proposals] = await Promise.all([
      prisma.client.findUnique({ where: { id: clientId } }),
      prisma.whitelistedWallet.findMany({ where: { clientId }, orderBy: { createdAt: 'desc' } }),
      prisma.deposit.findMany({ where: { clientId }, orderBy: { createdAt: 'desc' }, take: 50, include: { Documents: { select: { id: true, filename: true, sha256: true } } } }),
      prisma.withdrawal.findMany({ where: { clientId }, orderBy: { createdAt: 'desc' }, take: 50, include: { Documents: { select: { id: true, filename: true, sha256: true } } } }),
      prisma.transaction.findMany({ where: { clientId }, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.proposal.findMany({ where: { clientId }, orderBy: { createdAt: 'desc' }, take: 100 }),
    ]);
    if (!client) throw new NotFoundError('Client not found');

    const proposalFor = (key: 'depositId' | 'withdrawalId', id: string) => proposals.find((p) => p[key] === id) ?? null;

    // Settlements this client can act on: minted deposits, read live from the contract.
    const minted = deposits.filter((d) => d.status === 'MINTED');
    const settlements = (
      await Promise.all(
        minted.map(async (d) => {
          try {
            const s = await blockchainService.getSettlement(d.referenceId);
            if (!s.exists) return null;
            return { referenceId: d.referenceId, status: s.status, partner: s.partner, amount: blockchainService.fromUnits(s.amount), corridor: s.corridor };
          } catch {
            return null;
          }
        }),
      )
    ).filter(Boolean);

    return {
      client: { id: client.id, name: client.name },
      wallets: wallets.map((w) => WalletService.serialize(w)),
      deposits: deposits.map((d) => ({ ...d, verification: DaoService.verificationSummary(proposalFor('depositId', d.id)) })),
      withdrawals: withdrawals.map((w) => ({ ...w, verification: DaoService.verificationSummary(proposalFor('withdrawalId', w.id)) })),
      transactions,
      settlements,
    };
  }
}
