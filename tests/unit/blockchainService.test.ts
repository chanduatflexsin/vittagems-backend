import { ethers } from 'ethers';
import { ADDR, HASH } from '../helpers/chain';

jest.mock('../../src/blockchain/KYCComplianceService', () => ({
  kycComplianceService: { isVerified: jest.fn(), preflightWarnings: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../src/blockchain/chain', () => ({
  ...jest.requireActual('../../src/blockchain/chain'),
  txOverrides: jest.fn().mockResolvedValue({}),
}));

import { BlockchainService } from '../../src/blockchain/BlockchainService';
import { kycComplianceService } from '../../src/blockchain/KYCComplianceService';
import { SETTLEMENT_ABI } from '../../src/blockchain/abi';
import { env } from '../../src/config/env';

const kyc = kycComplianceService as unknown as { isVerified: jest.Mock; preflightWarnings: jest.Mock };
const iface = new ethers.Interface(SETTLEMENT_ABI);

const encodeLog = (event: string, args: unknown[]) => {
  const { data, topics } = iface.encodeEventLog(iface.getEvent(event)!, args);
  return { address: env.VITTAGEM_CONTRACT_ADDRESS, data, topics };
};

let nextReceipt: any = { status: 1, blockNumber: 7, logs: [] };

/** A service whose network objects are replaced with stubs: nothing leaves the process. */
const make = (over: { provider?: any; reader?: any; contract?: any } = {}) => {
  const service = new BlockchainService() as any;
  service.provider = { getNetwork: async () => ({ chainId: BigInt(env.CHAIN_ID) }), getBlockNumber: async () => 1, getCode: async () => '0x6080', getTransactionReceipt: async () => nextReceipt, ...over.provider };
  service.reader = {
    interface: iface,
    kycRegistry: async () => env.KYC_REGISTRY_ADDRESS,
    TREASURY_ADMIN: async () => HASH,
    SETTLEMENT_AGENT: async () => HASH,
    hasRole: async () => true,
    ...over.reader,
  };
  if (over.contract) service.contract = over.contract;
  return service as BlockchainService;
};

describe('BlockchainService.preflight', () => {
  it('passes with the right chain, bytecode at both contracts and a matching kycRegistry()', async () => {
    await expect(make().preflight()).resolves.toBeUndefined();
  });

  it('fails when the RPC is unreachable', async () => {
    const svc = make({ provider: { getNetwork: async () => { throw new Error('ECONNREFUSED'); } } });
    await expect(svc.preflight()).rejects.toMatchObject({ code: 'CHAIN_UNREACHABLE' });
  });

  it('fails on a CHAIN_ID mismatch', async () => {
    const svc = make({ provider: { getNetwork: async () => ({ chainId: 1n }) } });
    await expect(svc.preflight()).rejects.toMatchObject({ code: 'CHAIN_ID_MISMATCH' });
  });

  it('fails when there is no bytecode at VITTAGEM_CONTRACT_ADDRESS', async () => {
    const svc = make({ provider: { getCode: async (a: string) => (a === env.VITTAGEM_CONTRACT_ADDRESS ? '0x' : '0x6080') } });
    await expect(svc.preflight()).rejects.toMatchObject({ code: 'SETTLEMENT_CONTRACT_MISSING' });
  });

  it('fails when there is no bytecode at KYC_REGISTRY_ADDRESS', async () => {
    const svc = make({ provider: { getCode: async (a: string) => (a === env.KYC_REGISTRY_ADDRESS ? '0x' : '0x6080') } });
    await expect(svc.preflight()).rejects.toMatchObject({ code: 'KYC_REGISTRY_MISSING' });
  });

  it('fails when kycRegistry() points somewhere else', async () => {
    const svc = make({ reader: { kycRegistry: async () => ADDR.partnerA } });
    await expect(svc.preflight()).rejects.toMatchObject({ code: 'KYC_REGISTRY_MISMATCH' });
  });
});

describe('BlockchainService.assertPartnerEligible', () => {
  const svc = (approved: boolean, frozen: boolean, verified: boolean) => {
    kyc.isVerified.mockResolvedValue(verified);
    return make({ reader: { approvedPartners: async () => approved, frozenAccounts: async () => frozen } });
  };

  it('passes for an approved, unfrozen, KYC-verified partner', async () => {
    await expect(svc(true, false, true).assertPartnerEligible(ADDR.partnerA)).resolves.toBeUndefined();
    expect(kyc.isVerified).toHaveBeenCalledWith(ADDR.partnerA);
  });

  it.each([
    ['not approved', false, false, true, 'PARTNER_NOT_APPROVED_ONCHAIN'],
    ['frozen', true, true, true, 'ACCOUNT_FROZEN'],
    ['not KYC verified', true, false, false, 'KYC_VERIFICATION_REQUIRED'],
  ])('blocks a partner that is %s', async (_n, approved, frozen, verified, code) => {
    await expect(svc(approved as boolean, frozen as boolean, verified as boolean).assertPartnerEligible(ADDR.partnerA)).rejects.toMatchObject({ code, statusCode: 403 });
  });
});

describe('BlockchainService transactions', () => {
  const contractFor = (fn: string, logs: any[] = [], staticCall: jest.Mock = jest.fn().mockResolvedValue(undefined)) => {
    nextReceipt = { status: 1, blockNumber: 7, logs };
    const call = jest.fn().mockResolvedValue({ hash: '0xabc' });
    return { call, staticCall, contract: { getFunction: (name: string) => (name === fn ? Object.assign(call, { staticCall }) : (() => { throw new Error(`unexpected ${name}`); })()) } };
  };

  it('submitDepositProposal sends the real arguments (18-decimal units, bank reference, proof hash)', async () => {
    const { call, staticCall, contract } = contractFor('submitDepositProposal');
    const svc = make({ contract });

    const res = await svc.submitDepositProposal({ referenceId: 'DEP-1', partnerAddress: ADDR.partnerA, amount: '1000.5', corridor: 'US-MX', bankReference: 'UTR1', proofHash: HASH });

    const expected = ['DEP-1', ADDR.partnerA, ethers.parseUnits('1000.5', 18), 'US-MX', 'UTR1', HASH];
    expect(staticCall).toHaveBeenCalledWith(...expected); // dry run first
    expect(call).toHaveBeenCalledWith(...expected, {});
    expect(res).toMatchObject({ txHash: '0xabc', blockNumber: 7 });
  });

  it('parses MintCompleted and DepositVoteCast from the vote receipt', async () => {
    const logs = [
      encodeLog('DepositVoteCast', ['REF-1', ADDR.dao1, true, 'ok', 100n]),
      encodeLog('MintCompleted', ['REF-1', ADDR.partnerA, 5n, 100n]),
      { address: ADDR.partnerB, data: '0x', topics: [HASH] }, // someone else's log is ignored
    ];
    const { contract } = contractFor('voteOnDeposit', logs);
    const signer = {} as any;
    const svc = make({ contract: { getFunction: contract.getFunction, connect: () => contract } as any });

    const res = await svc.voteOnDeposit(signer, 'REF-1', true, 'ok');

    expect(res.events.map((e) => e.name)).toEqual(['DepositVoteCast', 'MintCompleted']);
    expect(res.events[1].args.amount).toBe(5n);
    expect(res.events[0].args.voter).toBe(ADDR.dao1);
  });

  it('surfaces the contract revert reason from the dry run and never broadcasts', async () => {
    const staticCall = jest.fn().mockRejectedValue({ reason: 'Already voted' });
    const { call, contract } = contractFor('voteOnDeposit', [], staticCall);
    const svc = make({ contract: { getFunction: contract.getFunction, connect: () => contract } as any });

    await expect(svc.voteOnDeposit({} as any, 'REF-1', true, '')).rejects.toThrow(/Already voted/);
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps waiting through RPC rate-limit errors instead of failing a broadcast transaction', async () => {
    let n = 0;
    const { contract } = contractFor('expireDepositProposal');
    nextReceipt = { status: 1, blockNumber: 9, logs: [] };
    const svc = make({ contract, provider: { getTransactionReceipt: async () => { if (++n < 3) throw new Error('429 Too Many Requests'); return nextReceipt; } } });
    jest.useFakeTimers({ advanceTimers: true });
    const p = svc.expireDepositProposal('REF-1');
    await jest.advanceTimersByTimeAsync(30_000);
    jest.useRealTimers();
    expect(await p).toMatchObject({ blockNumber: 9 });
    expect(n).toBe(3);
  });

  it('votes are sent through the member-signed contract, not the operator contract', async () => {
    const operator = contractFor('voteOnWithdrawal');
    const member = contractFor('voteOnWithdrawal');
    const connect = jest.fn().mockReturnValue(member.contract);
    const svc = make({ contract: { getFunction: operator.contract.getFunction, connect } as any });
    const signer = { id: 'member-signer' } as any;

    await svc.voteOnWithdrawal(signer, 'REF-1', false, 'no payout');

    expect(connect).toHaveBeenCalledWith(signer);
    expect(member.call).toHaveBeenCalled();
    expect(operator.call).not.toHaveBeenCalled();
  });

  it('requestWithdrawal passes the window seconds', async () => {
    const { call, contract } = contractFor('requestWithdrawal');
    await make({ contract }).requestWithdrawal('REF-1', 600);
    expect(call).toHaveBeenCalledWith('REF-1', 600n, {});
  });

  it('a reverted receipt is an error', async () => {
    nextReceipt = { status: 0, blockNumber: 1, logs: [] };
    const call = jest.fn().mockResolvedValue({ hash: '0xbad' });
    const contract = { getFunction: () => Object.assign(call, { staticCall: jest.fn() }) } as any;
    await expect(make({ contract }).expireDepositProposal('REF-1')).rejects.toThrow(/reverted/);
  });
});

describe('BlockchainService reads', () => {
  it('maps getSettlement incl. bankReference / proofHash and the new status enum', async () => {
    const svc = make({
      reader: { getSettlement: async () => ({ referenceId: 'R', partner: ADDR.partnerA, amount: 5n, status: 1, createdAt: 1n, updatedAt: 2n, corridor: 'C', bankReference: 'UTR', proofHash: HASH }) },
    });
    const s = await svc.getSettlement('R');
    expect(s).toMatchObject({ status: 'PENDING_MINT_APPROVAL', bankReference: 'UTR', proofHash: HASH, exists: true });
  });

  it('maps getDepositProposal / getWithdrawalProposal (status enum, expiry as Date)', async () => {
    const svc = make({
      reader: {
        getDepositProposal: async () => ({ referenceId: 'R', partner: ADDR.partnerA, amount: 1n, corridor: '', bankReference: 'U', proofHash: HASH, approvals: 1n, rejections: 0n, expiresAt: 2_000_000_000n, status: 1 }),
        getWithdrawalProposal: async () => ({ referenceId: 'R', partner: ADDR.partnerA, amount: 1n, payoutBankReference: 'P', payoutProofHash: HASH, payoutProofSubmitted: true, approvals: 0n, rejections: 2n, expiresAt: 2_000_000_000n, extensionsUsed: 1n, previousStatus: 2, status: 3 }),
      },
    });
    expect(await svc.getDepositProposal('R')).toMatchObject({ status: 'PENDING', approvals: 1, exists: true });
    expect(await svc.getWithdrawalProposal('R')).toMatchObject({ status: 'REJECTED', previousStatus: 'MINTED', payoutProofSubmitted: true, extensionsUsed: 1 });
    expect((await svc.getDepositProposal('R')).expiresAt.getTime()).toBe(2_000_000_000_000);
  });

  it('a NONE proposal does not exist', async () => {
    const svc = make({ reader: { getDepositProposal: async () => ({ referenceId: '', partner: ethers.ZeroAddress, amount: 0n, corridor: '', bankReference: '', proofHash: ethers.ZeroHash, approvals: 0n, rejections: 0n, expiresAt: 0n, status: 0 }) } });
    expect((await svc.getDepositProposal('x')).exists).toBe(false);
  });

  it('reads DAO config from the contract', async () => {
    const n = (v: number) => async () => BigInt(v);
    const svc = make({ reader: { daoQuorum: n(3), depositVotingWindow: n(3600), withdrawalVotingWindow: n(1800), withdrawalExtensionDuration: n(900), maxWithdrawalExtensions: n(2) } });
    expect(await svc.getDaoConfig()).toEqual({ quorum: 3, depositWindowSeconds: 3600, withdrawalWindowSeconds: 1800, extensionSeconds: 900, maxExtensions: 2 });
  });
});
