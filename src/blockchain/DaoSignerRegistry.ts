import { ethers } from "ethers";
import { env } from "../config/env";
import { getProvider } from "./chain";
import { ResilientNonceSigner } from "./ResilientNonceSigner";
import { AppError } from "../utils/errors";

/**
 * Maps a DAO member's wallet address to the signer that casts that member's vote.
 *
 * Each member votes from its own DAO_MEMBER wallet - never from a shared operator
 * key. The default implementation reads per-member keys from DAO_MEMBER_KEYS; a
 * custody/KMS provider can replace it by implementing DaoSigner.
 */
export interface DaoSigner {
  address: string;
  signer: ethers.Signer;
}

export interface DaoSignerProvider {
  has(address: string): boolean;
  get(address: string): DaoSigner;
  addresses(): string[];
}

class EnvDaoSignerProvider implements DaoSignerProvider {
  private readonly signers = new Map<string, DaoSigner>();

  constructor(keys: Record<string, string>) {
    const provider = getProvider();
    for (const [configured, key] of Object.entries(keys)) {
      const wallet = new ethers.Wallet(key, provider);
      if (wallet.address.toLowerCase() !== configured.toLowerCase()) {
        throw new Error(`DAO_MEMBER_KEYS: key for ${configured} derives address ${wallet.address}`);
      }
      this.signers.set(wallet.address.toLowerCase(), {
        address: wallet.address,
        signer: new ResilientNonceSigner(wallet),
      });
    }
  }

  has(address: string) {
    return this.signers.has(address.toLowerCase());
  }

  get(address: string): DaoSigner {
    const s = this.signers.get(address.toLowerCase());
    if (!s) {
      throw new AppError(
        `No signing key is configured for DAO member wallet ${address}. Add it to DAO_MEMBER_KEYS or the custody signer.`,
        503,
        "DAO_SIGNER_NOT_CONFIGURED",
      );
    }
    return s;
  }

  addresses() {
    return [...this.signers.values()].map((s) => s.address);
  }
}

export let daoSigners: DaoSignerProvider = new EnvDaoSignerProvider(env.DAO_MEMBER_KEYS);

/** Swap in a custody/KMS-backed provider (also used by tests). */
export function setDaoSignerProvider(p: DaoSignerProvider) {
  daoSigners = p;
}
