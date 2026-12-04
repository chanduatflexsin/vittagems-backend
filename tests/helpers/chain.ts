import { ethers } from 'ethers';

/** Valid, distinct test addresses. */
export const ADDR = {
  partnerA: '0x1111111111111111111111111111111111111111',
  partnerB: '0x2222222222222222222222222222222222222222',
  dao1: '0x3333333333333333333333333333333333333333',
  dao2: '0x4444444444444444444444444444444444444444',
};

export const HASH = '0x' + 'ab'.repeat(32);

/** A fully stubbed BlockchainService: every method is a jest.fn, nothing touches a network. */
export const makeBlockchainMock = () => {
  const tx = (hash = '0xtxhash', events: any[] = []) => ({ txHash: hash, blockNumber: 1, events });
  return {
    preflight: jest.fn().mockResolvedValue(undefined),
    hasRole: jest.fn().mockResolvedValue(true),
    ensureOperatorRoles: jest.fn().mockResolvedValue(undefined),
    isPartnerApproved: jest.fn().mockResolvedValue(true),
    isFrozen: jest.fn().mockResolvedValue(false),
    assertPartnerEligible: jest.fn().mockResolvedValue(undefined),
    registerPartner: jest.fn().mockResolvedValue(tx('0xregister')),
    removePartner: jest.fn().mockResolvedValue(tx('0xremove')),
    submitDepositProposal: jest.fn().mockResolvedValue(tx('0xsubmit')),
    voteOnDeposit: jest.fn().mockResolvedValue(tx('0xvote')),
    expireDepositProposal: jest.fn().mockResolvedValue(tx('0xexpire')),
    transfer: jest.fn().mockResolvedValue(tx('0xtransfer')),
    requestWithdrawal: jest.fn().mockResolvedValue(tx('0xlock')),
    submitWithdrawalPayoutProof: jest.fn().mockResolvedValue(tx('0xproof')),
    extendWithdrawalWindow: jest.fn().mockResolvedValue(tx('0xextend')),
    voteOnWithdrawal: jest.fn().mockResolvedValue(tx('0xvote')),
    expireWithdrawalProposal: jest.fn().mockResolvedValue(tx('0xexpire')),
    getSettlement: jest.fn(),
    getDepositProposal: jest.fn(),
    getWithdrawalProposal: jest.fn(),
    getDaoConfig: jest.fn().mockResolvedValue({
      quorum: 2, depositWindowSeconds: 3600, withdrawalWindowSeconds: 3600, extensionSeconds: 1800, maxExtensions: 3,
    }),
    getOutstandingBalance: jest.fn().mockResolvedValue(0n),
    getChainTimestamp: jest.fn().mockImplementation(async () => Math.floor(Date.now() / 1000)),
    findEventTx: jest.fn().mockResolvedValue('0xevent'),
    getTransactionStatus: jest.fn().mockResolvedValue('CONFIRMED'),
    toUnits: (a: string) => ethers.parseUnits(a, 18),
    fromUnits: (a: bigint) => ethers.formatUnits(a, 18),
  };
};

export const settlement = (over: Record<string, any> = {}) => ({
  referenceId: 'REF-1',
  partner: ADDR.partnerA,
  amount: ethers.parseUnits('100', 18),
  status: 'MINTED',
  createdAt: 1n,
  updatedAt: 1n,
  corridor: 'DEFAULT',
  bankReference: 'UTR1',
  proofHash: HASH,
  exists: true,
  ...over,
});

export const depositProposal = (over: Record<string, any> = {}) => ({
  referenceId: 'REF-1',
  partner: ADDR.partnerA,
  amount: ethers.parseUnits('100', 18),
  corridor: 'DEFAULT',
  bankReference: 'UTR1',
  proofHash: HASH,
  approvals: 0,
  rejections: 0,
  expiresAt: new Date(Date.now() + 3600_000),
  status: 'PENDING',
  exists: true,
  ...over,
});

export const withdrawalProposal = (over: Record<string, any> = {}) => ({
  referenceId: 'REF-1',
  partner: ADDR.partnerA,
  amount: ethers.parseUnits('100', 18),
  payoutBankReference: '',
  payoutProofHash: ethers.ZeroHash,
  payoutProofSubmitted: false,
  approvals: 0,
  rejections: 0,
  expiresAt: new Date(Date.now() + 3600_000),
  extensionsUsed: 0,
  previousStatus: 'MINTED',
  status: 'PENDING',
  exists: true,
  ...over,
});
