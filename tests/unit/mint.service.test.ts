import { prismaMock } from '../setup';
import { makeBlockchainMock, ADDR } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: require('../helpers/chain').makeBlockchainMock(),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({ kycComplianceService: {} }));
jest.mock('../../src/modules/webhooks/webhook.service', () => ({ WebhookService: { dispatch: jest.fn() } }));

import { MintService } from '../../src/modules/mint/mint.service';
import { transactionQueue } from '../../src/workers/transaction.worker';
import { blockchainService } from '../../src/blockchain/BlockchainService';

const chain = blockchainService as unknown as ReturnType<typeof makeBlockchainMock>;
const sha = 'cd'.repeat(32);

describe('MintService.processMintRequest', () => {
  const input = { clientId: 'c1', idempotencyKey: 'idem-1', amount: '50', referenceId: 'DEP-1', toAddress: ADDR.partnerA };
  const deposit = { id: 'd1', clientId: 'c1', status: 'PENDING_VERIFICATION', amount: '50', referenceId: 'DEP-1', bankReference: 'UTR1' };

  beforeEach(() => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ address: ADDR.partnerA, status: 'ACTIVE' } as any);
    prismaMock.deposit.findUnique.mockResolvedValue(deposit as any);
    prismaMock.proofDocument.findMany.mockResolvedValue([{ sha256: sha }] as any);
    prismaMock.transaction.findFirst.mockResolvedValue(null);
    prismaMock.proposal.create.mockResolvedValue({ id: 'p1', state: 'QUEUED' } as any);
    prismaMock.transaction.create.mockResolvedValue({ id: 'tx-1', status: 'PENDING' } as any);
  });

  it('404s for an unknown deposit', async () => {
    prismaMock.deposit.findUnique.mockResolvedValue(null);
    await expect(MintService.processMintRequest(input)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('409s when the deposit was already submitted', async () => {
    prismaMock.deposit.findUnique.mockResolvedValue({ ...deposit, status: 'PENDING_MINT_APPROVAL' } as any);
    await expect(MintService.processMintRequest(input)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('is blocked when the partner is not eligible on-chain (approvedPartners / KYC)', async () => {
    chain.assertPartnerEligible.mockRejectedValueOnce(Object.assign(new Error('no KYC'), { statusCode: 403 }));
    await expect(MintService.processMintRequest(input)).rejects.toMatchObject({ statusCode: 403 });
    expect(transactionQueue.add).not.toHaveBeenCalled();
  });

  it('refuses to invent a proof hash: bank proof documents are required', async () => {
    prismaMock.proofDocument.findMany.mockResolvedValue([]);
    await expect(MintService.processMintRequest(input)).rejects.toMatchObject({ statusCode: 400 });
    expect(transactionQueue.add).not.toHaveBeenCalled();
  });

  it('never submits twice: if an earlier attempt already reached the chain it restores that proposal', async () => {
    prismaMock.proposal.findFirst.mockResolvedValue({ id: 'p-old', state: 'FAILED' } as any);
    prismaMock.proposal.findUnique.mockResolvedValue({ id: 'p-old', state: 'FAILED', type: 'DEPOSIT', referenceId: 'DEP-1', depositId: 'd1', clientId: 'c1' } as any);
    chain.getDepositProposal.mockResolvedValue({ exists: true, status: 'PENDING', expiresAt: new Date(Date.now() + 60_000), approvals: 0, rejections: 0, amount: 1n, partner: ADDR.partnerA });

    await expect(MintService.processMintRequest(input)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/already on-chain/) });
    expect(transactionQueue.add).not.toHaveBeenCalled();
    expect(prismaMock.proposal.create).not.toHaveBeenCalled();
  });

  it('409s when a mint is already in flight for the deposit', async () => {
    prismaMock.transaction.findFirst.mockResolvedValue({ id: 'tx-old' } as any);
    await expect(MintService.processMintRequest(input)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('stores the SHA-256 proofHash, opens a QUEUED proposal and enqueues submitDepositProposal', async () => {
    const res = await MintService.processMintRequest({ ...input, corridor: 'US-MX' });

    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { proofHash: '0x' + sha } });
    expect(prismaMock.proposal.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'DEPOSIT', state: 'QUEUED', documentHash: '0x' + sha, proofReference: 'UTR1' }) }),
    );
    expect(transactionQueue.add).toHaveBeenCalledWith('process-mint', {
      transactionId: 'tx-1',
      proposalId: 'p1',
      toAddress: ADDR.partnerA,
      amount: '50',
      referenceId: 'DEP-1',
      bankReference: 'UTR1',
      proofHash: '0x' + sha,
      corridor: 'US-MX',
    });
    expect(res.proofHash).toBe('0x' + sha);
    // Nothing is minted here: no chain write happens in the request path.
    expect(chain.submitDepositProposal).not.toHaveBeenCalled();
  });

  it('combines several documents into one order-independent hash', async () => {
    prismaMock.proofDocument.findMany.mockResolvedValue([{ sha256: 'aa'.repeat(32) }, { sha256: 'bb'.repeat(32) }] as any);
    const a = await MintService.processMintRequest(input);
    prismaMock.proofDocument.findMany.mockResolvedValue([{ sha256: 'bb'.repeat(32) }, { sha256: 'aa'.repeat(32) }] as any);
    const b = await MintService.processMintRequest(input);
    expect(a.proofHash).toBe(b.proofHash);
    expect(a.proofHash).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
