import { ethers } from 'ethers';
import { prismaMock } from '../setup';
import { makeBlockchainMock, ADDR } from '../helpers/chain';

jest.mock('../../src/blockchain/BlockchainService', () => ({
  blockchainService: Object.assign(require('../helpers/chain').makeBlockchainMock(), { isDefaultAdmin: jest.fn() }),
}));
jest.mock('../../src/blockchain/KYCComplianceService', () => ({ kycComplianceService: {} }));
jest.mock('../../src/modules/clients/client.service', () => ({ ClientService: { registerClient: jest.fn().mockResolvedValue({}) } }));

import { AuthService } from '../../src/modules/auth/auth.service';
import { verifySession } from '../../src/middleware/session';
import { blockchainService } from '../../src/blockchain/BlockchainService';
import { ClientService } from '../../src/modules/clients/client.service';

const chain = blockchainService as any;
const wallet = ethers.Wallet.createRandom();
const sign = async (w: ethers.Wallet = wallet) => {
  const { message } = AuthService.issueNonce(w.address);
  return w.signMessage(message);
};

describe('AuthService wallet sign-in', () => {
  it('rejects a signature from a different wallet', async () => {
    const { message } = AuthService.issueNonce(wallet.address);
    const other = ethers.Wallet.createRandom();
    await expect(AuthService.login(wallet.address, await other.signMessage(message), 'DAO')).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });

  it('a message is single-use', async () => {
    const { message } = AuthService.issueNonce(wallet.address);
    const sig = await wallet.signMessage(message);
    chain.isDefaultAdmin.mockResolvedValue(true);
    await AuthService.login(wallet.address, sig, 'ADMIN');
    await expect(AuthService.login(wallet.address, sig, 'ADMIN')).rejects.toMatchObject({ code: 'NONCE_EXPIRED' });
  });

  it('ADMIN: only a DEFAULT_ADMIN wallet gets a session', async () => {
    chain.isDefaultAdmin.mockResolvedValue(false);
    await expect(AuthService.login(wallet.address, await sign(), 'ADMIN')).rejects.toMatchObject({ code: 'NOT_ADMIN', statusCode: 403 });

    chain.isDefaultAdmin.mockResolvedValue(true);
    const res = await AuthService.login(wallet.address, await sign(), 'ADMIN');
    expect(verifySession(res.token)).toMatchObject({ role: 'ADMIN', address: wallet.address });
  });

  it('DAO: must be a registered member AND hold DAO_MEMBER on-chain', async () => {
    prismaMock.daoMember.findUnique.mockResolvedValue(null);
    await expect(AuthService.login(wallet.address, await sign(), 'DAO')).rejects.toMatchObject({ code: 'NOT_DAO_MEMBER' });

    prismaMock.daoMember.findUnique.mockResolvedValue({ id: 'm1', name: 'Priya', isActive: true } as any);
    chain.hasRole.mockResolvedValueOnce(false);
    await expect(AuthService.login(wallet.address, await sign(), 'DAO')).rejects.toMatchObject({ code: 'NOT_DAO_MEMBER_ONCHAIN' });

    const res = await AuthService.login(wallet.address, await sign(), 'DAO');
    expect(verifySession(res.token)).toMatchObject({ role: 'DAO', subjectId: 'm1' });
  });

  it('CLIENT: not onboarded / PENDING wallets cannot sign in; ACTIVE can', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(null);
    await expect(AuthService.login(wallet.address, await sign(), 'CLIENT')).rejects.toMatchObject({ code: 'NOT_ONBOARDED' });

    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ status: 'PENDING', client: { id: 'c1', isActive: true } } as any);
    await expect(AuthService.login(wallet.address, await sign(), 'CLIENT')).rejects.toMatchObject({ code: 'WALLET_NOT_ACTIVE' });

    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ status: 'ACTIVE', client: { id: 'c1', name: 'Acme', isActive: true } } as any);
    const res = await AuthService.login(wallet.address, await sign(), 'CLIENT');
    expect(verifySession(res.token)).toMatchObject({ role: 'CLIENT', subjectId: 'c1' });
  });

  it('rejects an unknown role', async () => {
    await expect(AuthService.login(wallet.address, 'x', 'ROOT' as any)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('AuthService onboarding', () => {
  it('requires proof of wallet ownership before creating the client', async () => {
    const other = ethers.Wallet.createRandom();
    const { message } = AuthService.issueNonce(wallet.address);
    await expect(AuthService.registerClient('Acme', wallet.address, await other.signMessage(message))).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
    expect(ClientService.registerClient).not.toHaveBeenCalled();
  });

  it('creates the client + PENDING wallet and reports PENDING', async () => {
    prismaMock.whitelistedWallet.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'PENDING', reason: null, createdAt: new Date(), client: { id: 'c1', name: 'Acme' } } as any);

    const res: any = await AuthService.registerClient('Acme', wallet.address, await sign());

    expect(ClientService.registerClient).toHaveBeenCalledWith('Acme', expect.arrayContaining(['MINT', 'WITHDRAW']), wallet.address);
    expect(res).toMatchObject({ registered: true, status: 'PENDING', companyName: 'Acme' });
  });

  it('409s if the wallet is already registered and not re-appliable', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue({ status: 'ACTIVE', clientId: 'c1' } as any);
    await expect(AuthService.registerClient('Acme', wallet.address, await sign())).rejects.toMatchObject({ statusCode: 409 });
  });

  it('status of an unknown wallet is NOT_REGISTERED', async () => {
    prismaMock.whitelistedWallet.findUnique.mockResolvedValue(null);
    expect(await AuthService.onboardingStatus(ADDR.partnerA)).toMatchObject({ registered: false, status: 'NOT_REGISTERED' });
  });
});
