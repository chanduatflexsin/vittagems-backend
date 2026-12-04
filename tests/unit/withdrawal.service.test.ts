import { prismaMock } from '../setup';
import { makeBlockchainMock, settlement, ADDR, withdrawalProposal } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: require('../helpers/chain').makeBlockchainMock(),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({ kycComplianceService: {} }));
jest.mock('../../src/modules/webhooks/webhook.service', () => ({ WebhookService: { dispatch: jest.fn() } }));

import { WithdrawalService } from '../../src/modules/withdrawals/withdrawal.service';
import { transactionQueue } from '../../src/workers/transaction.worker';
import { blockchainService } from '../../src/blockchain/BlockchainService';

const chain = blockchainService as unknown as ReturnType<typeof makeBlockchainMock>;
const sha = 'ef'.repeat(32);

describe('WithdrawalService.createWithdrawalRequest', () => {
  const input = {
    clientId: 'c1', idempotencyKey: 'idem-1', amount: '100', bankDetails: { iban: 'X' },
    fromAddress: ADDR.partnerA, referenceId: 'REF-1',
  };

  beforeEach(() => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ status: 'ACTIVE' } as any);
    prismaMock.blockchainAccount.findFirst.mockResolvedValue({ id: 'a1' } as any);
    prismaMock.withdrawal.findUnique.mockResolvedValue(null);
    prismaMock.withdrawal.findFirst.mockResolvedValue(null);
    chain.getSettlement.mockResolvedValue(settlement());
    prismaMock.withdrawal.create.mockResolvedValue({ id: 'wd-1', status: 'LOCK_PENDING' } as any);
    prismaMock.proposal.create.mockResolvedValue({ id: 'p1', state: 'QUEUED' } as any);
    prismaMock.transaction.create.mockResolvedValue({ id: 'lock-1' } as any);
  });

  it('requires a referenceId', async () => {
    await expect(WithdrawalService.createWithdrawalRequest({ ...input, referenceId: '' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('checks the partner on-chain (approved + KYC) before anything is queued', async () => {
    chain.assertPartnerEligible.mockRejectedValueOnce(Object.assign(new Error('KYC'), { statusCode: 403 }));
    await expect(WithdrawalService.createWithdrawalRequest(input)).rejects.toMatchObject({ statusCode: 403 });
    expect(transactionQueue.add).not.toHaveBeenCalled();
  });

  it('rejects a settlement that is not MINTED/TRANSFERRED on-chain', async () => {
    chain.getSettlement.mockResolvedValue(settlement({ status: 'ON_HOLD' }));
    await expect(WithdrawalService.createWithdrawalRequest(input)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rejects a settlement owned by someone else', async () => {
    chain.getSettlement.mockResolvedValue(settlement({ partner: ADDR.partnerB }));
    await expect(WithdrawalService.createWithdrawalRequest(input)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects a partial amount (the contract locks the whole settlement)', async () => {
    await expect(WithdrawalService.createWithdrawalRequest({ ...input, amount: '10' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('409s when a withdrawal of the settlement is already in progress', async () => {
    prismaMock.withdrawal.findFirst.mockResolvedValue({ id: 'wd-old' } as any);
    await expect(WithdrawalService.createWithdrawalRequest(input)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('creates LOCK_PENDING withdrawal + QUEUED proposal + AWAITING_APPROVAL burn, and enqueues the lock', async () => {
    const res = await WithdrawalService.createWithdrawalRequest({ ...input, windowMinutes: 10 });

    expect(prismaMock.withdrawal.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ referenceId: 'REF-1', fromAddress: ADDR.partnerA, status: 'LOCK_PENDING' }),
    });
    expect(prismaMock.transaction.create).toHaveBeenCalledWith({ data: expect.objectContaining({ type: 'BURN', status: 'AWAITING_APPROVAL' }) });
    expect(transactionQueue.add).toHaveBeenCalledWith('process-lock', { transactionId: 'lock-1', proposalId: 'p1', referenceId: 'REF-1', windowSeconds: 600 });
    expect(chain.requestWithdrawal).not.toHaveBeenCalled(); // done by the worker, not the request
    expect(res.status).toBe('LOCK_PENDING');
  });

  it('returns the existing withdrawal for a repeated idempotency key', async () => {
    prismaMock.withdrawal.findUnique.mockResolvedValue({ id: 'wd-9', status: 'LOCKED' } as any);
    const res = await WithdrawalService.createWithdrawalRequest(input);
    expect(res.withdrawalId).toBe('wd-9');
    expect(prismaMock.withdrawal.create).not.toHaveBeenCalled();
  });
});

describe('WithdrawalService.submitPayoutProof', () => {
  const wd = { id: 'wd-1', clientId: 'c1', status: 'LOCKED', referenceId: 'REF-1' };

  beforeEach(() => {
    prismaMock.withdrawal.findUnique.mockResolvedValue(wd as any);
    prismaMock.proposal.findFirst.mockResolvedValue({ id: 'p1', state: 'PENDING' } as any);
    prismaMock.proofDocument.findMany.mockResolvedValue([{ sha256: sha }] as any);
    prismaMock.transaction.findMany.mockResolvedValue([]);
  });

  it('requires a payout reference', async () => {
    await expect(WithdrawalService.submitPayoutProof('wd-1', 'c1', {})).rejects.toMatchObject({ statusCode: 400 });
  });

  it('409s while the lock is still pending', async () => {
    prismaMock.withdrawal.findUnique.mockResolvedValue({ ...wd, status: 'LOCK_PENDING' } as any);
    await expect(WithdrawalService.submitPayoutProof('wd-1', 'c1', { payoutReference: 'UTR9' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('requires payout documents - the hash is never invented', async () => {
    prismaMock.proofDocument.findMany.mockResolvedValue([]);
    await expect(WithdrawalService.submitPayoutProof('wd-1', 'c1', { payoutReference: 'UTR9' })).rejects.toMatchObject({ statusCode: 400 });
    expect(chain.submitWithdrawalPayoutProof).not.toHaveBeenCalled();
  });

  it('writes the UTR and SHA-256 payoutProofHash on-chain and moves to PAYOUT_SUBMITTED', async () => {
    await WithdrawalService.submitPayoutProof('wd-1', 'c1', { payoutReference: 'UTR9' }).catch(() => undefined);

    expect(chain.submitWithdrawalPayoutProof).toHaveBeenCalledWith('REF-1', 'UTR9', '0x' + sha);
    expect(prismaMock.withdrawal.update).toHaveBeenCalledWith({
      where: { id: 'wd-1' },
      data: { status: 'PAYOUT_SUBMITTED', payoutReference: 'UTR9', payoutProofHash: '0x' + sha },
    });
    expect(prismaMock.proposal.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ proofTxHash: '0xproof', payoutProofHash: '0x' + sha }) }),
    );
  });
});

describe('WithdrawalService.requestExtension', () => {
  it('calls extendWithdrawalWindow on-chain and syncs the window', async () => {
    prismaMock.withdrawal.findUnique.mockResolvedValue({ id: 'wd-1', clientId: 'c1' } as any);
    const open = { id: 'p1', clientId: 'c1', type: 'WITHDRAWAL', state: 'PENDING', referenceId: 'REF-1', expiresAt: new Date(Date.now() + 60_000), withdrawalId: 'wd-1' };
    prismaMock.proposal.findFirst.mockResolvedValue(open as any);
    prismaMock.proposal.findUnique.mockResolvedValue(open as any);
    prismaMock.proposal.update.mockResolvedValue(open as any);
    prismaMock.transaction.findMany.mockResolvedValue([]);
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ extensionsUsed: 1 }));

    await WithdrawalService.requestExtension('wd-1', 'c1', 'bank slow').catch(() => undefined);

    expect(chain.extendWithdrawalWindow).toHaveBeenCalledWith('REF-1');
  });

  it('maps the contract\'s max-extension revert to a 409', async () => {
    prismaMock.withdrawal.findUnique.mockResolvedValue({ id: 'wd-1', clientId: 'c1' } as any);
    const open = { id: 'p1', clientId: 'c1', type: 'WITHDRAWAL', state: 'PENDING', referenceId: 'REF-1', expiresAt: new Date(Date.now() + 60_000) };
    prismaMock.proposal.findFirst.mockResolvedValue(open as any);
    prismaMock.proposal.findUnique.mockResolvedValue(open as any);
    const { AppError } = require('../../src/utils/errors');
    chain.extendWithdrawalWindow.mockRejectedValueOnce(new AppError('Blockchain extendWithdrawalWindow failed: Max extensions reached', 500, 'BLOCKCHAIN_ERROR'));

    await expect(WithdrawalService.requestExtension('wd-1', 'c1', 'slow')).rejects.toMatchObject({ statusCode: 409 });
  });
});
