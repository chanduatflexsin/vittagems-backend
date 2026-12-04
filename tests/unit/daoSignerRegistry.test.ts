import { ethers } from 'ethers';

describe('DaoSignerRegistry', () => {
  const wallet = ethers.Wallet.createRandom();

  const load = (keys: Record<string, string>) => {
    jest.resetModules();
    const { env } = require('../../src/config/env');
    env.DAO_MEMBER_KEYS = keys;
    return require('../../src/blockchain/DaoSignerRegistry') as typeof import('../../src/blockchain/DaoSignerRegistry');
  };

  it('maps each member wallet to its own signer', () => {
    const { daoSigners } = load({ [wallet.address]: wallet.privateKey });
    expect(daoSigners.has(wallet.address.toLowerCase())).toBe(true);
    expect(daoSigners.get(wallet.address).address).toBe(wallet.address);
    expect(daoSigners.addresses()).toEqual([wallet.address]);
  });

  it('refuses a key that does not derive the configured address', () => {
    expect(() => load({ [ethers.Wallet.createRandom().address]: wallet.privateKey })).toThrow(/derives address/);
  });

  it('errors clearly for a member with no configured key', () => {
    const { daoSigners } = load({});
    expect(() => daoSigners.get(wallet.address)).toThrow(/No signing key/);
  });

  it('DAO_MEMBER_KEYS is validated at startup', () => {
    jest.resetModules();
    process.env.DAO_MEMBER_KEYS = '{"nope":"x"}';
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    try {
      require('../../src/config/env');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      delete process.env.DAO_MEMBER_KEYS;
    }
  });
});
