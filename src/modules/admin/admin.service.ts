import { PrismaClient } from '@prisma/client';
import { ethers } from 'ethers';
import { env } from '../../config/env';
import { blockchainService } from '../../blockchain/BlockchainService';
import { kycComplianceService } from '../../blockchain/KYCComplianceService';
import { DaoService } from '../dao/dao.service';
import { NotFoundError } from '../../utils/errors';

const prisma = new PrismaClient();

export class AdminService {
  /** Contract wiring, operator roles and DAO configuration - everything an admin checks before a test run. */
  static async system() {
    const operator = blockchainService.signerAddress;
    const issuer = kycComplianceService.issuerAddress;
    const [opTreasury, opAgent, issuerOk, dao, daoRole, agentRole, treasuryRole] = await Promise.all([
      blockchainService.hasRole('TREASURY_ADMIN', operator),
      blockchainService.hasRole('SETTLEMENT_AGENT', operator),
      kycComplianceService.preflightWarnings().then((w) => w.length === 0),
      DaoService.config(),
      blockchainService.getRoleHash('DAO_MEMBER'),
      blockchainService.getRoleHash('SETTLEMENT_AGENT'),
      blockchainService.getRoleHash('TREASURY_ADMIN'),
    ]);
    return {
      chainId: env.CHAIN_ID,
      settlementAddress: env.VITTAGEM_CONTRACT_ADDRESS,
      kycRegistryAddress: env.KYC_REGISTRY_ADDRESS,
      operator: { address: operator, TREASURY_ADMIN: opTreasury, SETTLEMENT_AGENT: opAgent },
      kycIssuer: { address: issuer, CLAIM_ISSUER_ROLE: issuerOk },
      roles: { DEFAULT_ADMIN: ethers.ZeroHash, DAO_MEMBER: daoRole, SETTLEMENT_AGENT: agentRole, TREASURY_ADMIN: treasuryRole },
      dao,
    };
  }

  static async listDaoMembers() {
    const members = await prisma.daoMember.findMany({ orderBy: { createdAt: 'asc' } });
    return Promise.all(
      members.map(async (m) => ({
        memberId: m.id,
        name: m.name,
        walletAddress: m.walletAddress,
        isActive: m.isActive,
        createdAt: m.createdAt,
        hasDaoRoleOnChain: m.walletAddress ? await blockchainService.hasRole('DAO_MEMBER', m.walletAddress).catch(() => false) : false,
      })),
    );
  }

  static async addDaoMember(name: string, walletAddress: string) {
    return DaoService.registerMember(name, walletAddress);
  }

  static async removeDaoMember(memberId: string) {
    const m = await prisma.daoMember.findUnique({ where: { id: memberId } });
    if (!m) throw new NotFoundError('DAO member not found');
    return DaoService.deactivateMember(memberId);
  }
}
