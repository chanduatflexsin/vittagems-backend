import { prismaMock } from '../setup';
import { makeBlockchainMock, ADDR, HASH } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: require('../helpers/chain').makeBlockchainMock(),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({
  kycComplianceService: {
    setIdentity: jest.fn().mockResolvedValue('0xkyc'),
    revokeIdentity: jest.fn().mockResolvedValue('0xrevokekyc'),
  },
}));

import { WalletService } from '../../src/modules/wallets/wallet.service';
import { blockchainService } from '../../src/blockchain/BlockchainService';
import { kycComplianceService } from '../../src/blockchain/KYCComplianceService';

const chain = blockchainService as unknown as ReturnType<typeof makeBlockchainMock>;
const kyc = kycComplianceService as unknown as { setIdentity: jest.Mock; revokeIdentity: jest.Mock };
const future = Math.floor(Date.now() / 1000) + 86_400;
const pending = { id: 'w1', address: ADDR.partnerA.toLowerCase(), label: 'Acme', status: 'PENDING', clientId: 'c1' };

describe('WalletService.request / assertActive', () => {
  it('rejects a malformed address', async () => {
    await expect(WalletService.request('c1', 'nope', 'x')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('assertActive is always enforced: unknown and PENDING wallets are blocked', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(null);
    await expect(WalletService.assertActive(ADDR.partnerA, 'destination')).rejects.toMatchObject({ code: 'WALLET_NOT_WHITELISTED' });
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(pending as any);
    await expect(WalletService.assertActive(ADDR.partnerA, 'destination')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('assertEligible adds the real on-chain partner + KYC gate', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ ...pending, status: 'ACTIVE' } as any);
    await WalletService.assertEligible(ADDR.partnerA, 'source');
    expect(chain.assertPartnerEligible).toHaveBeenCalledWith(ADDR.partnerA, 'source');
  });
});

describe('WalletService.approve (registerPartner + setIdentity on-chain)', () => {
  beforeEach(() => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(pending as any);
    prismaMock.whitelistedWallet.update.mockResolvedValue({ ...pending, status: 'ACTIVE' } as any);
    chain.isPartnerApproved.mockResolvedValue(false);
  });

  it('requires a real 32-byte claimsHash - it never fabricates one', async () => {
    await expect(WalletService.approve('w1', 'Priya', { validUntil: future })).rejects.toMatchObject({ statusCode: 400 });
    await expect(WalletService.approve('w1', 'Priya', { claimsHash: '0x' + '0'.repeat(64), validUntil: future })).rejects.toMatchObject({ statusCode: 400 });
    expect(chain.registerPartner).not.toHaveBeenCalled();
  });

  it('requires a future validUntil', async () => {
    await expect(WalletService.approve('w1', 'Priya', { claimsHash: HASH, validUntil: 5 })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('calls registerPartner then setIdentity with the evidence hash, then marks ACTIVE', async () => {
    await WalletService.approve('w1', 'Priya', { claimsHash: HASH, validUntil: future });

    expect(chain.registerPartner).toHaveBeenCalledWith(expect.stringMatching(new RegExp(ADDR.partnerA, 'i')), 'Acme');
    expect(kyc.setIdentity).toHaveBeenCalledWith(expect.any(String), future, HASH);
    expect(prismaMock.whitelistedWallet.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: expect.objectContaining({ status: 'ACTIVE', kycClaimsHash: HASH, kycTxHash: '0xkyc', registerTxHash: '0xregister' }),
    });
  });

  it('skips registerPartner when already approved on-chain', async () => {
    chain.isPartnerApproved.mockResolvedValue(true);
    await WalletService.approve('w1', 'Priya', { claimsHash: HASH, validUntil: future });
    expect(chain.registerPartner).not.toHaveBeenCalled();
    expect(kyc.setIdentity).toHaveBeenCalled();
  });

  it('stays PENDING when the on-chain KYC transaction fails', async () => {
    kyc.setIdentity.mockRejectedValueOnce(new Error('missing CLAIM_ISSUER_ROLE'));
    await expect(WalletService.approve('w1', 'Priya', { claimsHash: HASH, validUntil: future })).rejects.toThrow('CLAIM_ISSUER_ROLE');
    expect(prismaMock.whitelistedWallet.update).not.toHaveBeenCalled();
  });
});

describe('WalletService.reject / revoke', () => {
  it('rejects only PENDING wallets and needs a reason', async () => {
    await expect(WalletService.reject('w1', 'P', '')).rejects.toMatchObject({ statusCode: 400 });
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ ...pending, status: 'ACTIVE' } as any);
    await expect(WalletService.reject('w1', 'P', 'no')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('revoke calls revokeIdentity and removePartner on-chain', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ ...pending, status: 'ACTIVE' } as any);
    prismaMock.whitelistedWallet.update.mockResolvedValue({ ...pending, status: 'REVOKED' } as any);
    chain.isPartnerApproved.mockResolvedValue(true);

    await WalletService.revoke('w1', 'Priya', 'KYC expired');

    expect(kyc.revokeIdentity).toHaveBeenCalled();
    expect(chain.removePartner).toHaveBeenCalled();
    expect(prismaMock.whitelistedWallet.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'REVOKED', revokeTxHash: '0xremove' }) }),
    );
  });

  it('revoke requires an ACTIVE wallet', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(pending as any);
    await expect(WalletService.revoke('w1', 'P', 'x')).rejects.toMatchObject({ statusCode: 409 });
  });
});
