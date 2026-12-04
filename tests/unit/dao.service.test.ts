import { prismaMock } from '../setup';
import { makeBlockchainMock, ADDR, depositProposal, withdrawalProposal, settlement } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: require('../helpers/chain').makeBlockchainMock(),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({ kycComplianceService: {} }));
jest.mock('../../src/modules/webhooks/webhook.service', () => ({ WebhookService: { dispatch: jest.fn().mockResolvedValue(undefined) } }));
const mockSigner = { sign: 'dao-member-signer' };
jest.mock('../../src/blockchain/DaoSignerRegistry', () => ({
  daoSigners: {
    has: jest.fn().mockReturnValue(true),
    get: jest.fn((address: string) => ({ address, signer: mockSigner })),
    addresses: jest.fn().mockReturnValue([]),
  },
}));

import { DaoService } from '../../src/modules/dao/dao.service';
import { transactionQueue } from '../../src/workers/transaction.worker';
import { blockchainService } from '../../src/blockchain/BlockchainService';
import { WebhookService } from '../../src/modules/webhooks/webhook.service';
import { daoSigners } from '../../src/blockchain/DaoSignerRegistry';
import { AppError } from '../../src/utils/errors';
import { ethers } from 'ethers';
import { env } from '../../src/config/env';

const chain = blockchainService as unknown as ReturnType<typeof makeBlockchainMock>;
const member = { id: 'm1', name: 'Priya', walletAddress: ADDR.dao1 };
const future = () => new Date(Date.now() + 600_000);
const past = () => new Date(Date.now() - 60_000);

const proposal = (over: Record<string, any> = {}) => ({
  id: 'p1', clientId: 'c1', type: 'DEPOSIT', state: 'PENDING', amount: { toString: () => '100' },
  providerAddress: ADDR.partnerA, referenceId: 'REF-1', depositId: 'd1', withdrawalId: null, payoutReference: null,
  quorumRequired: 2, votesFor: 0, votesAgainst: 0, expiresAt: future(), extensionCount: 0, bankDelayFlagged: false,
  client: { id: 'c1', name: 'XPZ' }, deposit: { id: 'd1', status: 'PENDING_MINT_APPROVAL', currency: 'USD', Documents: [] }, withdrawal: null,
  Votes: [], Events: [], createdAt: new Date(), ...over,
});

const mockProposalRow = (over: Record<string, any> = {}) => {
  const row = proposal(over);
  prismaMock.proposal.findUnique.mockResolvedValue(row as any);
  prismaMock.proposal.findUniqueOrThrow.mockResolvedValue(row as any);
  prismaMock.proposal.update.mockResolvedValue(row as any);
  prismaMock.proposal.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.proposalEvent.create.mockResolvedValue({} as any);
  prismaMock.transaction.updateMany.mockResolvedValue({ count: 1 });
  prismaMock.proposalVote.findMany.mockResolvedValue([]);
  return row;
};

describe('DaoService.registerMember (admin action, wallet-based)', () => {
  it('registers a wallet that already holds DAO_MEMBER on-chain - no secret is stored', async () => {
    prismaMock.daoMember.findUnique.mockResolvedValue(null);
    prismaMock.daoMember.create.mockResolvedValue({ id: 'm1', name: 'Priya' } as any);

    const res = await DaoService.registerMember('Priya', ADDR.dao1);

    expect(chain.hasRole).toHaveBeenCalledWith('DAO_MEMBER', ADDR.dao1);
    expect(prismaMock.daoMember.create).toHaveBeenCalledWith({ data: expect.objectContaining({ walletAddress: ADDR.dao1 }) });
    expect(res).toMatchObject({ memberId: 'm1', walletAddress: ADDR.dao1 });
    expect(res).not.toHaveProperty('token');
  });

  it('requires a wallet address', async () => {
    await expect(DaoService.registerMember('Priya', '')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses a wallet that lacks DAO_MEMBER on-chain', async () => {
    chain.hasRole.mockResolvedValueOnce(false);
    await expect(DaoService.registerMember('Priya', ADDR.dao1)).rejects.toMatchObject({ statusCode: 403, code: 'NOT_DAO_MEMBER_ONCHAIN' });
  });

  it('409s when the wallet is already an active member', async () => {
    prismaMock.daoMember.findUnique.mockResolvedValue({ name: 'Other', isActive: true } as any);
    await expect(DaoService.registerMember('Priya', ADDR.dao1)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('re-activates a previously removed member', async () => {
    prismaMock.daoMember.findUnique.mockResolvedValue({ id: 'm9', name: 'Old', isActive: false } as any);
    prismaMock.daoMember.update.mockResolvedValue({ id: 'm9', name: 'Priya' } as any);
    await DaoService.registerMember('Priya', ADDR.dao1);
    expect(prismaMock.daoMember.update).toHaveBeenCalledWith({ where: { id: 'm9' }, data: { name: 'Priya', isActive: true } });
  });
});

describe('DaoService.confirmVote (vote sent from the member\'s own wallet)', () => {
  const txHash = '0x' + 'a1'.repeat(32);
  const refHash = ethers.id('REF-1');
  const voteEvent = (over: Record<string, any> = {}) => ({
    name: 'DepositVoteCast',
    args: { referenceId: { hash: refHash }, voter: ADDR.dao1, approve: true, comment: 'ok', ...over },
  });
  const receipt = (over: Record<string, any> = {}) => ({ status: 1, to: env.VITTAGEM_CONTRACT_ADDRESS, from: ADDR.dao1, logs: [], ...over });

  beforeEach(() => {
    mockProposalRow();
    chain.getDepositProposal.mockResolvedValue(depositProposal({ approvals: 1 }));
    (chain as any).getReceipt = jest.fn().mockResolvedValue(receipt());
    (chain as any).parseEvents = jest.fn().mockReturnValue([voteEvent()]);
  });

  it('rejects a malformed hash', async () => {
    await expect(DaoService.confirmVote('p1', member, '0x12')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('409s while the transaction is not mined', async () => {
    (chain as any).getReceipt.mockResolvedValue(null);
    await expect(DaoService.confirmVote('p1', member, txHash)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rejects a reverted transaction', async () => {
    (chain as any).getReceipt.mockResolvedValue(receipt({ status: 0 }));
    await expect(DaoService.confirmVote('p1', member, txHash)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('rejects a transaction with no vote event from the settlement contract', async () => {
    (chain as any).parseEvents.mockReturnValue([]);
    await expect(DaoService.confirmVote('p1', member, txHash)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('accepts a vote the wallet routed through a forwarder/smart-account (receipt.to is not the settlement)', async () => {
    (chain as any).getReceipt.mockResolvedValue(receipt({ to: ADDR.partnerB }));
    await DaoService.confirmVote('p1', member, txHash);
    expect(prismaMock.proposalVote.upsert).toHaveBeenCalled();
  });

  it("rejects someone else's vote, or a vote on another proposal", async () => {
    (chain as any).parseEvents.mockReturnValue([voteEvent({ voter: ADDR.dao2 })]);
    await expect(DaoService.confirmVote('p1', member, txHash)).rejects.toMatchObject({ statusCode: 400 });
    (chain as any).parseEvents.mockReturnValue([voteEvent({ referenceId: { hash: ethers.id('OTHER') } })]);
    await expect(DaoService.confirmVote('p1', member, txHash)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('records the verified vote with its tx hash and syncs the chain outcome', async () => {
    await DaoService.confirmVote('p1', member, txHash);

    expect(prismaMock.proposalVote.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ memberId: 'm1', decision: 'APPROVE', comment: 'ok', txHash }) }),
    );
    expect(chain.getDepositProposal).toHaveBeenCalled();
  });
});

describe('DaoService.castVote', () => {
  beforeEach(() => {
    mockProposalRow();
    chain.getDepositProposal.mockResolvedValue(depositProposal({ approvals: 1 }));
  });

  it('rejects an unknown decision and a REJECT without a comment', async () => {
    await expect(DaoService.castVote('p1', member, 'MAYBE')).rejects.toMatchObject({ statusCode: 400 });
    await expect(DaoService.castVote('p1', member, 'REJECT', '  ')).rejects.toMatchObject({ statusCode: 400 });
    expect(chain.voteOnDeposit).not.toHaveBeenCalled();
  });

  it('a member without a bound wallet cannot vote', async () => {
    await expect(DaoService.castVote('p1', { ...member, walletAddress: null }, 'APPROVE')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('409s when the proposal is not open for voting', async () => {
    mockProposalRow({ state: 'EXECUTED' });
    await expect(DaoService.castVote('p1', member, 'APPROVE')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('a withdrawal cannot be voted on until the payout proof is on-chain', async () => {
    mockProposalRow({ type: 'WITHDRAWAL', depositId: null, withdrawalId: 'w1' });
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ payoutProofSubmitted: false }));
    await expect(DaoService.castVote('p1', member, 'APPROVE')).rejects.toMatchObject({ statusCode: 409 });
    expect(chain.voteOnWithdrawal).not.toHaveBeenCalled();
  });

  it("signs voteOnDeposit with the MEMBER's own signer, not the operator", async () => {
    await DaoService.castVote('p1', member, 'APPROVE', 'UTR matches');

    expect(daoSigners.get).toHaveBeenCalledWith(ADDR.dao1);
    expect(chain.voteOnDeposit).toHaveBeenCalledWith(mockSigner, 'REF-1', true, 'UTR matches');
    expect(prismaMock.proposalVote.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ memberId: 'm1', decision: 'APPROVE', txHash: '0xvote' }) }),
    );
  });

  it('passes approve=false and the rejection comment on-chain', async () => {
    await DaoService.castVote('p1', member, 'REJECT', 'UTR not on statement');
    expect(chain.voteOnDeposit).toHaveBeenCalledWith(mockSigner, 'REF-1', false, 'UTR not on statement');
  });

  it('maps the contract "Already voted" revert to 409', async () => {
    chain.voteOnDeposit.mockRejectedValueOnce(new AppError('Blockchain voteOnDeposit failed: Already voted', 500, 'BLOCKCHAIN_ERROR'));
    await expect(DaoService.castVote('p1', member, 'APPROVE')).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/already voted/i) });
  });

  it('forbids a wallet that lost DAO_MEMBER on-chain', async () => {
    chain.hasRole.mockResolvedValueOnce(false);
    await expect(DaoService.castVote('p1', member, 'APPROVE')).rejects.toMatchObject({ statusCode: 403 });
  });

  it('when the vote reaches on-chain quorum the contract mints: deposit MINTED, tx CONFIRMED with the mint hash', async () => {
    chain.getDepositProposal.mockResolvedValue(depositProposal({ approvals: 2, status: 'APPROVED' }));
    chain.getSettlement.mockResolvedValue(settlement());
    chain.voteOnDeposit.mockResolvedValue({ txHash: '0xmintvote', blockNumber: 5, events: [{ name: 'DepositVoteCast', args: {} }, { name: 'MintCompleted', args: {} }] });

    await DaoService.castVote('p1', member, 'APPROVE');

    expect(prismaMock.proposal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: 'EXECUTED', executeTxHash: '0xmintvote' }) }),
    );
    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'MINTED' } });
    expect(prismaMock.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'CONFIRMED', blockchainTxHash: '0xmintvote' } }),
    );
    expect(WebhookService.dispatch).toHaveBeenCalledWith('c1', 'mint.completed', expect.objectContaining({ blockchainTxHash: '0xmintvote' }));
  });
});

describe('DaoService.sync - deposits', () => {
  it('quorum rejection: deposit REJECTED, mint transaction FAILED, nothing minted', async () => {
    mockProposalRow();
    chain.getDepositProposal.mockResolvedValue(depositProposal({ rejections: 2, status: 'REJECTED' }));
    prismaMock.proposalVote.findMany.mockResolvedValue([{ comment: 'UTR mismatch' }] as any);

    await DaoService.sync('p1', { txHash: '0xrej', events: [{ name: 'DepositProposalRejected', args: {} }] });

    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'REJECTED' } });
    expect(prismaMock.transaction.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED' }) }));
    expect(chain.getSettlement).not.toHaveBeenCalled();
  });

  it('expiry: deposit EXPIRED', async () => {
    mockProposalRow();
    chain.getDepositProposal.mockResolvedValue(depositProposal({ status: 'EXPIRED' }));

    await DaoService.sync('p1');

    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'EXPIRED' } });
    expect(chain.findEventTx).toHaveBeenCalledWith('DepositProposalExpired', 'REF-1');
  });

  it('a vote cast outside this API is picked up and its mint hash found from chain events', async () => {
    mockProposalRow();
    chain.getDepositProposal.mockResolvedValue(depositProposal({ approvals: 2, status: 'APPROVED' }));
    chain.getSettlement.mockResolvedValue(settlement());
    chain.findEventTx.mockResolvedValue('0xoutofband');

    await DaoService.sync('p1');

    expect(chain.findEventTx).toHaveBeenCalledWith('MintCompleted', 'REF-1');
    expect(prismaMock.proposal.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ executeTxHash: '0xoutofband' }) }));
  });

  it('is idempotent: a proposal already resolved is not processed twice', async () => {
    mockProposalRow({ state: 'EXECUTED' });
    chain.getDepositProposal.mockResolvedValue(depositProposal({ approvals: 2, status: 'APPROVED' }));
    await DaoService.sync('p1');
    expect(prismaMock.deposit.update).not.toHaveBeenCalled();
    expect(WebhookService.dispatch).not.toHaveBeenCalled();
  });

  it('only mirrors counts while the on-chain proposal is still PENDING', async () => {
    mockProposalRow();
    chain.getDepositProposal.mockResolvedValue(depositProposal({ approvals: 1 }));
    await DaoService.sync('p1');
    expect(prismaMock.proposal.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ votesFor: 1 }) }));
    expect(prismaMock.proposal.updateMany).not.toHaveBeenCalled();
  });
});

describe('DaoService.sync - withdrawals', () => {
  const wd = { type: 'WITHDRAWAL', depositId: null, withdrawalId: 'w1' };

  it('quorum approval: contract burned -> withdrawal SETTLED, burn CONFIRMED', async () => {
    mockProposalRow(wd);
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ approvals: 2, status: 'APPROVED', payoutProofSubmitted: true, payoutBankReference: 'UTR9' }));

    await DaoService.sync('p1', { txHash: '0xburn', events: [{ name: 'BurnCompleted', args: {} }] });

    expect(prismaMock.withdrawal.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { status: 'SETTLED' } });
    expect(prismaMock.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'CONFIRMED', blockchainTxHash: '0xburn' } }),
    );
  });

  it('quorum rejection: hold lifted -> withdrawal RELEASED, burn FAILED', async () => {
    mockProposalRow(wd);
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ rejections: 2, status: 'REJECTED', payoutProofSubmitted: true }));

    await DaoService.sync('p1', { txHash: '0xrel', events: [{ name: 'WithdrawalRejected', args: {} }] });

    expect(prismaMock.withdrawal.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { status: 'RELEASED' } });
    expect(prismaMock.proposal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: 'REJECTED', releaseTxHash: '0xrel' }) }),
    );
  });

  it('expiry: withdrawal RELEASED', async () => {
    mockProposalRow(wd);
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ status: 'EXPIRED' }));
    await DaoService.sync('p1');
    expect(prismaMock.withdrawal.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { status: 'RELEASED' } });
    expect(chain.findEventTx).toHaveBeenCalledWith('WithdrawalExpired', 'REF-1');
  });

  it('pending: a payout proof submitted on-chain moves the withdrawal LOCKED -> PAYOUT_SUBMITTED', async () => {
    mockProposalRow(wd);
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ payoutProofSubmitted: true, payoutBankReference: 'UTR9' }));
    await DaoService.sync('p1');
    expect(prismaMock.withdrawal.updateMany).toHaveBeenCalledWith({ where: { id: 'w1', status: 'LOCKED' }, data: { status: 'PAYOUT_SUBMITTED' } });
  });
});

describe('DaoService.markDepositSubmitted / markSubmissionFailed', () => {
  it('opens voting: PENDING, on-chain expiry and quorum copied from the contract, deposit PENDING_MINT_APPROVAL', async () => {
    mockProposalRow({ state: 'QUEUED' });
    chain.getDepositProposal.mockResolvedValue(depositProposal());

    await DaoService.markDepositSubmitted('p1', { txHash: '0xsubmit', blockNumber: 1, events: [] });

    expect(prismaMock.proposal.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: 'PENDING', quorumRequired: 2, requestTxHash: '0xsubmit' }) }),
    );
    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'PENDING_MINT_APPROVAL' } });
  });

  it('a failed withdrawal lock fails the withdrawal and its pending burn', async () => {
    mockProposalRow({ state: 'QUEUED', type: 'WITHDRAWAL', depositId: null, withdrawalId: 'w1' });
    await DaoService.markSubmissionFailed('p1', 'boom');
    expect(prismaMock.withdrawal.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { status: 'FAILED' } });
  });
});

describe('DaoService expiry sweeper', () => {
  it('queues expiry for a proposal whose window passed on-chain time (jobId dedups)', async () => {
    const row = mockProposalRow({ expiresAt: past() });
    prismaMock.proposal.findMany.mockResolvedValue([row] as any);
    chain.getDepositProposal.mockResolvedValue(depositProposal({ expiresAt: past() }));

    const queued = await DaoService.sweepExpired();

    expect(queued).toBe(1);
    expect(transactionQueue.add).toHaveBeenCalledWith('process-expire', { proposalId: 'p1' }, expect.objectContaining({ jobId: 'expire-p1' }));
  });

  it('does not queue proposals still inside their window', async () => {
    const row = mockProposalRow();
    prismaMock.proposal.findMany.mockResolvedValue([row] as any);
    chain.getDepositProposal.mockResolvedValue(depositProposal());
    expect(await DaoService.sweepExpired()).toBe(0);
  });

  it('expireOnChain calls expireDepositProposal and syncs to EXPIRED', async () => {
    mockProposalRow({ expiresAt: past() });
    chain.getDepositProposal.mockResolvedValueOnce(depositProposal({ expiresAt: past() })).mockResolvedValue(depositProposal({ status: 'EXPIRED' }));
    chain.expireDepositProposal.mockResolvedValue({ txHash: '0xexp', blockNumber: 9, events: [{ name: 'DepositProposalExpired', args: {} }] });

    await DaoService.expireOnChain('p1');

    expect(chain.expireDepositProposal).toHaveBeenCalledWith('REF-1');
    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'EXPIRED' } });
  });

  it('expireWithdrawalProposal for lapsed withdrawals', async () => {
    mockProposalRow({ type: 'WITHDRAWAL', depositId: null, withdrawalId: 'w1', expiresAt: past() });
    chain.getWithdrawalProposal.mockResolvedValueOnce(withdrawalProposal({ expiresAt: past() })).mockResolvedValue(withdrawalProposal({ status: 'EXPIRED' }));

    await DaoService.expireOnChain('p1');

    expect(chain.expireWithdrawalProposal).toHaveBeenCalledWith('REF-1');
    expect(prismaMock.withdrawal.update).toHaveBeenCalledWith({ where: { id: 'w1' }, data: { status: 'RELEASED' } });
  });

  it('skips the expiry transaction if the window was extended in the meantime', async () => {
    mockProposalRow({ type: 'WITHDRAWAL', depositId: null, withdrawalId: 'w1', expiresAt: past() });
    chain.getWithdrawalProposal.mockResolvedValue(withdrawalProposal({ expiresAt: future(), extensionsUsed: 1 }));
    prismaMock.proposal.update.mockResolvedValue(proposal({ type: 'WITHDRAWAL', expiresAt: future() }) as any);

    await DaoService.expireOnChain('p1');

    expect(chain.expireWithdrawalProposal).not.toHaveBeenCalled();
  });
});

describe('DaoService.recoverSubmission', () => {
  it('adopts an on-chain deposit proposal that the DB recorded as FAILED', async () => {
    mockProposalRow({ state: 'FAILED' });
    chain.getDepositProposal.mockResolvedValue(depositProposal());
    chain.findEventTx.mockResolvedValue('0xcreated');

    expect(await DaoService.recoverSubmission('p1')).toBe(true);

    expect(prismaMock.proposal.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'PENDING', requestTxHash: '0xcreated' }) }));
    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'PENDING_MINT_APPROVAL' } });
    expect(prismaMock.transaction.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'AWAITING_APPROVAL' }) }));
  });

  it('does nothing when the chain has no such proposal', async () => {
    mockProposalRow({ state: 'FAILED' });
    chain.getDepositProposal.mockResolvedValue(depositProposal({ status: 'NONE', exists: false }));
    expect(await DaoService.recoverSubmission('p1')).toBe(false);
    expect(prismaMock.deposit.update).not.toHaveBeenCalled();
  });

  it('ignores proposals that are not QUEUED/FAILED', async () => {
    mockProposalRow({ state: 'PENDING' });
    expect(await DaoService.recoverSubmission('p1')).toBe(false);
  });

  it('the sweeper recovers recent FAILED submissions', async () => {
    const stuck = proposal({ state: 'FAILED' });
    prismaMock.proposal.findMany.mockResolvedValueOnce([stuck] as any).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockProposalRow({ state: 'FAILED' });
    chain.getDepositProposal.mockResolvedValue(depositProposal());
    await DaoService.sweepExpired();
    expect(prismaMock.deposit.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { status: 'PENDING_MINT_APPROVAL' } });
  });
});

describe('DaoService.backfillHashes', () => {
  beforeEach(() => { prismaMock.proposalVote.findMany.mockResolvedValue([]); });

  it('records the mint transaction hash that could not be read at resolution time', async () => {
    const row = proposal({ state: 'EXECUTED', executeTxHash: null, requestTxHash: '0xreq' });
    prismaMock.proposal.findMany.mockResolvedValue([row] as any);
    prismaMock.proposal.update.mockResolvedValue(row as any);
    prismaMock.transaction.findFirst.mockResolvedValue({ id: 'tx1', blockchainTxHash: null } as any);
    chain.findEventTx.mockResolvedValue('0xmint');

    await DaoService.backfillHashes();

    expect(chain.findEventTx).toHaveBeenCalledWith('MintCompleted', 'REF-1');
    expect(prismaMock.proposal.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { executeTxHash: '0xmint' } });
    expect(prismaMock.transaction.update).toHaveBeenCalledWith({ where: { id: 'tx1' }, data: { blockchainTxHash: '0xmint' } });
  });

  it('reads the mint hash from the vote receipts when the RPC cannot serve eth_getLogs', async () => {
    const row = proposal({ state: 'EXECUTED', executeTxHash: null, requestTxHash: '0xreq' });
    prismaMock.proposal.findMany.mockResolvedValue([row] as any);
    prismaMock.proposal.update.mockResolvedValue(row as any);
    prismaMock.transaction.findFirst.mockResolvedValue(null);
    prismaMock.proposalVote.findMany.mockResolvedValue([{ txHash: '0xvote2' }, { txHash: '0xvote1' }] as any);
    (chain as any).getReceipt = jest.fn(async (h: string) => ({ logs: [h] }));
    (chain as any).parseEvents = jest.fn((logs: string[]) => (logs[0] === '0xvote2' ? [{ name: 'MintCompleted', args: {} }] : [{ name: 'DepositVoteCast', args: {} }]));
    chain.findEventTx.mockResolvedValue(null);

    await DaoService.backfillHashes();

    expect(prismaMock.proposal.update).toHaveBeenCalledWith({ where: { id: 'p1' }, data: { executeTxHash: '0xvote2' } });
    expect(chain.findEventTx).not.toHaveBeenCalled();
  });

  it('writes nothing when the lookup finds no event', async () => {
    prismaMock.proposal.findMany.mockResolvedValue([proposal({ state: 'EXECUTED', executeTxHash: null, requestTxHash: '0xreq' })] as any);
    chain.findEventTx.mockResolvedValue(null);
    await DaoService.backfillHashes();
    expect(prismaMock.proposal.update).not.toHaveBeenCalled();
  });
});
