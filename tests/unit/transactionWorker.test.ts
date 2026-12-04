import { prismaMock } from '../setup';
import { makeBlockchainMock, ADDR, HASH } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: require('../helpers/chain').makeBlockchainMock(),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({ kycComplianceService: {} }));
jest.mock('../../src/modules/webhooks/webhook.service', () => ({ WebhookService: { dispatch: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../src/modules/dao/dao.service', () => ({
  DaoService: {
    markDepositSubmitted: jest.fn().mockResolvedValue(undefined),
    markWithdrawalLocked: jest.fn().mockResolvedValue(undefined),
    markSubmissionFailed: jest.fn().mockResolvedValue(undefined),
    expireOnChain: jest.fn().mockResolvedValue(undefined),
    recoverSubmission: jest.fn().mockResolvedValue(false),
  },
}));

import { transactionWorker } from '../../src/workers/transaction.worker';
import { blockchainService } from '../../src/blockchain/BlockchainService';
import { WebhookService } from '../../src/modules/webhooks/webhook.service';
import { DaoService } from '../../src/modules/dao/dao.service';

const chain = blockchainService as unknown as ReturnType<typeof makeBlockchainMock>;
const run = (job: any) => (transactionWorker as any).__processor(job);
const active = { status: 'ACTIVE' } as any;

describe('transaction.worker', () => {
  beforeEach(() => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(active);
  });

  it('skips a transaction that is no longer PENDING', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 'tx-1', status: 'CONFIRMED' } as any);
    await run({ name: 'process-mint', data: { transactionId: 'tx-1' } });
    expect(chain.submitDepositProposal).not.toHaveBeenCalled();
  });

  describe('process-mint', () => {
    const job = {
      name: 'process-mint',
      data: { transactionId: 'tx-1', proposalId: 'p1', toAddress: ADDR.partnerA, amount: '50', referenceId: 'DEP-1', bankReference: 'UTR1', proofHash: HASH, corridor: 'US-MX' },
    };
    const tx = { id: 'tx-1', clientId: 'c1', type: 'MINT', status: 'PENDING', amount: '50' };

    it('submits the deposit PROPOSAL (not a mint) and leaves the transaction AWAITING_APPROVAL', async () => {
      prismaMock.transaction.findUnique.mockResolvedValue(tx as any);

      await run(job);

      expect(chain.submitDepositProposal).toHaveBeenCalledWith({
        referenceId: 'DEP-1', partnerAddress: ADDR.partnerA, amount: '50', corridor: 'US-MX', bankReference: 'UTR1', proofHash: HASH,
      });
      expect(prismaMock.transaction.update).toHaveBeenLastCalledWith({
        where: { id: 'tx-1' }, data: { status: 'AWAITING_APPROVAL', blockchainTxHash: '0xsubmit' },
      });
      expect(DaoService.markDepositSubmitted).toHaveBeenCalledWith('p1', expect.objectContaining({ txHash: '0xsubmit' }));
      expect(WebhookService.dispatch).toHaveBeenCalledWith('c1', 'mint.submitted', expect.anything());
    });

    it('re-checks on-chain eligibility at signing time', async () => {
      prismaMock.transaction.findUnique.mockResolvedValue(tx as any);
      chain.assertPartnerEligible.mockRejectedValueOnce(new Error('KYC expired'));

      await expect(run(job)).rejects.toThrow('KYC expired');

      expect(chain.submitDepositProposal).not.toHaveBeenCalled();
      expect(prismaMock.transaction.update).toHaveBeenLastCalledWith({ where: { id: 'tx-1' }, data: { status: 'FAILED', failureReason: 'KYC expired' } });
      expect(DaoService.markSubmissionFailed).toHaveBeenCalledWith('p1', 'KYC expired');
      expect(WebhookService.dispatch).toHaveBeenCalledWith('c1', 'mint.failed', expect.anything());
    });
  });

  it('process-transfer: ensures the operator is SETTLEMENT_AGENT, then transfers and confirms', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 'tx-2', clientId: 'c1', type: 'TRANSFER', status: 'PENDING', amount: '100', fromAddress: ADDR.partnerA } as any);

    await run({ name: 'process-transfer', data: { transactionId: 'tx-2', toAddress: ADDR.partnerB, amount: '100', referenceId: 'REF-1' } });

    expect(chain.ensureOperatorRoles).toHaveBeenCalled();
    expect(chain.transfer).toHaveBeenCalledWith('REF-1', ADDR.partnerB, '100');
    expect(prismaMock.transaction.update).toHaveBeenLastCalledWith({ where: { id: 'tx-2' }, data: { status: 'CONFIRMED', blockchainTxHash: '0xtransfer' } });
  });

  it('process-lock: calls requestWithdrawal with the window and records the lock', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 'tx-3', clientId: 'c1', type: 'LOCK', status: 'PENDING', amount: '100', fromAddress: ADDR.partnerA } as any);

    await run({ name: 'process-lock', data: { transactionId: 'tx-3', proposalId: 'p2', referenceId: 'REF-1', windowSeconds: 600 } });

    expect(chain.requestWithdrawal).toHaveBeenCalledWith('REF-1', 600);
    expect(DaoService.markWithdrawalLocked).toHaveBeenCalledWith('p2', expect.objectContaining({ txHash: '0xlock' }));
    expect(prismaMock.transaction.update).toHaveBeenLastCalledWith({ where: { id: 'tx-3' }, data: { status: 'CONFIRMED', blockchainTxHash: '0xlock' } });
  });

  it('a failed lock closes the proposal out', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 'tx-3', clientId: 'c1', type: 'LOCK', status: 'PENDING', amount: '100', fromAddress: ADDR.partnerA } as any);
    chain.requestWithdrawal.mockRejectedValueOnce(new Error('Invalid settlement status for withdrawal'));

    await expect(run({ name: 'process-lock', data: { transactionId: 'tx-3', proposalId: 'p2', referenceId: 'REF-1', windowSeconds: 0 } })).rejects.toThrow();

    expect(DaoService.markSubmissionFailed).toHaveBeenCalledWith('p2', 'Invalid settlement status for withdrawal');
  });

  it('adopts the chain state when a job errors but the proposal was in fact submitted (e.g. RPC rate limit)', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 'tx-1', clientId: 'c1', type: 'MINT', status: 'PENDING', amount: '50' } as any);
    chain.submitDepositProposal.mockRejectedValueOnce(new Error('429 Too Many Requests'));
    (DaoService.recoverSubmission as jest.Mock).mockResolvedValueOnce(true);

    await run({ name: 'process-mint', data: { transactionId: 'tx-1', proposalId: 'p1', toAddress: ADDR.partnerA, amount: '50', referenceId: 'DEP-1', bankReference: 'U', proofHash: HASH } });

    expect(DaoService.recoverSubmission).toHaveBeenCalledWith('p1');
    expect(DaoService.markSubmissionFailed).not.toHaveBeenCalled();
    expect(WebhookService.dispatch).not.toHaveBeenCalledWith('c1', 'mint.failed', expect.anything());
  });

  it('process-expire (sweeper) delegates to DaoService.expireOnChain without a Transaction row', async () => {
    await run({ name: 'process-expire', data: { proposalId: 'p9' } });
    expect(DaoService.expireOnChain).toHaveBeenCalledWith('p9');
    expect(prismaMock.transaction.findUnique).not.toHaveBeenCalled();
  });

  it('never executes direct mint/burn (those only happen inside the contract on DAO quorum)', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 'tx-4', clientId: 'c1', type: 'BURN', status: 'PENDING', amount: '1' } as any);
    await expect(run({ name: 'process-burn', data: { transactionId: 'tx-4' } })).rejects.toThrow('Unsupported transaction type');
  });
});
