import { prismaMock } from '../setup';
import { makeBlockchainMock, settlement, ADDR } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: require('../helpers/chain').makeBlockchainMock(),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({ kycComplianceService: {} }));

import { TransferService } from '../../src/modules/transfers/transfer.service';
import { transactionQueue } from '../../src/workers/transaction.worker';
import { blockchainService } from '../../src/blockchain/BlockchainService';

const chain = blockchainService as unknown as ReturnType<typeof makeBlockchainMock>;

describe('TransferService.processTransferRequest', () => {
  const input = { clientId: 'c1', idempotencyKey: 'idem-1', amount: '100', fromAddress: ADDR.partnerA, toAddress: ADDR.partnerB, referenceId: 'REF-1' };

  beforeEach(() => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ status: 'ACTIVE' } as any);
    prismaMock.blockchainAccount.findFirst.mockResolvedValue({ id: 'a1' } as any);
    chain.getSettlement.mockResolvedValue(settlement());
    prismaMock.transaction.create.mockResolvedValue({ id: 'tx-1', status: 'PENDING' } as any);
  });

  it('requires a referenceId', async () => {
    await expect(TransferService.processTransferRequest({ ...input, referenceId: '' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('verifies BOTH partners on-chain (approved + KYC) before queueing', async () => {
    await TransferService.processTransferRequest(input);
    expect(chain.assertPartnerEligible).toHaveBeenCalledWith(ADDR.partnerA, 'sending');
    expect(chain.assertPartnerEligible).toHaveBeenCalledWith(ADDR.partnerB, 'receiving');
    expect(transactionQueue.add).toHaveBeenCalledWith('process-transfer', expect.objectContaining({ referenceId: 'REF-1', toAddress: ADDR.partnerB }));
  });

  it('is blocked when the destination fails the on-chain KYC gate', async () => {
    chain.assertPartnerEligible.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('KYC'), { statusCode: 403 }));
    await expect(TransferService.processTransferRequest(input)).rejects.toMatchObject({ statusCode: 403 });
    expect(transactionQueue.add).not.toHaveBeenCalled();
  });

  it('403s when the client does not own the from address', async () => {
    prismaMock.blockchainAccount.findFirst.mockResolvedValue(null);
    await expect(TransferService.processTransferRequest(input)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('409s unless the on-chain settlement is MINTED', async () => {
    chain.getSettlement.mockResolvedValue(settlement({ status: 'PENDING_MINT_APPROVAL' }));
    await expect(TransferService.processTransferRequest(input)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('403s when the settlement belongs to another partner', async () => {
    chain.getSettlement.mockResolvedValue(settlement({ partner: ADDR.partnerB }));
    await expect(TransferService.processTransferRequest(input)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects an amount that differs from the settlement (the contract moves whole settlements)', async () => {
    await expect(TransferService.processTransferRequest({ ...input, amount: '99' })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('TransferService.getTransferStatus', () => {
  it('404s for another client', async () => {
    prismaMock.transaction.findUnique.mockResolvedValue({ id: 't', clientId: 'other', type: 'TRANSFER' } as any);
    await expect(TransferService.getTransferStatus('t', 'c1')).rejects.toMatchObject({ statusCode: 404 });
  });
});
