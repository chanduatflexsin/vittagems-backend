import { DepositService } from '../../src/modules/deposits/deposit.service';
import { prismaMock } from '../setup';

describe('DepositService.registerDeposit', () => {
  const base = { clientId: 'c1', amount: '100', currency: 'USD', referenceId: 'DEP-1' };

  it('requires a real bank reference (UTR)', async () => {
    await expect(DepositService.registerDeposit(base)).rejects.toMatchObject({ statusCode: 400 });
    expect(prismaMock.deposit.create).not.toHaveBeenCalled();
  });

  it('rejects a non-positive amount', async () => {
    await expect(DepositService.registerDeposit({ ...base, amount: '0', bankReference: 'UTR1' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('409s on a duplicate referenceId', async () => {
    prismaMock.deposit.findUnique.mockResolvedValue({ id: 'd1' } as any);
    await expect(DepositService.registerDeposit({ ...base, bankReference: 'UTR1' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('records the deposit as PENDING_VERIFICATION with its bank reference - nothing is verified or minted', async () => {
    prismaMock.deposit.findUnique.mockResolvedValue(null);
    prismaMock.deposit.create.mockResolvedValue({ id: 'd1', referenceId: 'DEP-1', status: 'PENDING_VERIFICATION' } as any);

    const res = await DepositService.registerDeposit({ ...base, proof: { bankReference: ' UTR1 ' } });

    expect(prismaMock.deposit.create).toHaveBeenCalledWith({
      data: { clientId: 'c1', amount: '100', currency: 'USD', referenceId: 'DEP-1', bankReference: 'UTR1', status: 'PENDING_VERIFICATION' },
    });
    expect(res.status).toBe('PENDING_VERIFICATION');
  });
});
