import { ethers } from "ethers";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import { AppError } from "../utils/errors";

/**
 * Shared standard-EVM connectivity: one JSON-RPC provider pinned to CHAIN_ID,
 * EIP-1559 fee handling, and revert-reason extraction.
 */

const SEPOLIA_CHAIN_ID = 11155111;
const SEPOLIA_MIN_PRIORITY_FEE = 1_000_000_000n;
const SEPOLIA_MIN_MAX_FEE = 2_000_000_000n;

/**
 * JSON-RPC provider that never exceeds the endpoint's request budget. Public RPCs allow only a few
 * calls per second per IP; bursts from page polling would otherwise surface as "429 exceeded maximum
 * retry limit". Calls are spaced RPC_MIN_INTERVAL_MS apart and a 429 is retried with backoff.
 */
class ThrottledProvider extends ethers.JsonRpcProvider {
  private static next = 0;
  private static async slot() {
    const wait = Math.max(0, ThrottledProvider.next - Date.now());
    ThrottledProvider.next = Math.max(Date.now(), ThrottledProvider.next) + env.RPC_MIN_INTERVAL_MS;
    if (wait) await new Promise((r) => setTimeout(r, wait));
  }

  override async _send(payload: any): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      await ThrottledProvider.slot();
      try {
        return await super._send(payload);
      } catch (error: any) {
        const msg = String(error?.message || error);
        if (attempt < 5 && /429|rate limit|retry limit|too many requests/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
          continue;
        }
        throw error;
      }
    }
  }
}

let providerInstance: ethers.JsonRpcProvider | null = null;

export function getProvider(): ethers.JsonRpcProvider {
  if (!providerInstance) {
    const network = ethers.Network.from(BigInt(env.CHAIN_ID));
    providerInstance = new ThrottledProvider(env.RPC_URL, network, {
      staticNetwork: network,
      // Public RPC endpoints cap batch size (e.g. 10 calls per request); single calls are always accepted.
      batchMaxCount: 1,
    });
  }
  return providerInstance;
}

/** EIP-1559 fees with a safety margin; legacy gasPrice only if the chain has no base fee. */
export async function txOverrides(
  provider: ethers.Provider = getProvider(),
): Promise<ethers.Overrides> {
  try {
    const feeData = await provider.getFeeData();

    if (env.CHAIN_ID === SEPOLIA_CHAIN_ID) {
      const prio = [
        ((feeData.maxPriorityFeePerGas ?? 0n) * 130n) / 100n,
        SEPOLIA_MIN_PRIORITY_FEE,
      ].reduce((a, b) => (b > a ? b : a));
      let baseFee = 0n;
      try {
        baseFee = (await provider.getBlock("latest"))?.baseFeePerGas ?? 0n;
      } catch (error: any) {
        logger.warn(`Could not read latest base fee: ${error.message}`);
      }
      const maxFee = [
        ((feeData.maxFeePerGas ?? 0n) * 130n) / 100n,
        baseFee * 2n + prio,
        SEPOLIA_MIN_MAX_FEE,
      ].reduce((a, b) => (b > a ? b : a));
      return { type: 2, maxFeePerGas: maxFee, maxPriorityFeePerGas: prio };
    }

    if (feeData.maxFeePerGas !== null && feeData.maxPriorityFeePerGas !== null) {
      return {
        type: 2,
        maxFeePerGas: (feeData.maxFeePerGas * 130n) / 100n,
        maxPriorityFeePerGas: (feeData.maxPriorityFeePerGas * 130n) / 100n,
      };
    }
    const gasPrice =
      feeData.gasPrice ?? BigInt(await (provider as any).send("eth_gasPrice", []));
    return { type: 0, gasPrice: (gasPrice * 130n) / 100n };
  } catch (err: any) {
    logger.warn(`Could not fetch feeData for txOverrides: ${err.message}`);
    if (env.CHAIN_ID === SEPOLIA_CHAIN_ID) {
      return {
        type: 2,
        maxFeePerGas: SEPOLIA_MIN_MAX_FEE,
        maxPriorityFeePerGas: SEPOLIA_MIN_PRIORITY_FEE,
      };
    }
    return {};
  }
}

/** Best human-readable reason from an ethers/RPC error. */
export function revertReason(error: any): string {
  return (
    error?.reason ||
    error?.revert?.args?.[0] ||
    error?.info?.error?.message ||
    error?.error?.message ||
    error?.shortMessage ||
    error?.message ||
    "unknown error"
  );
}

/** Is this an RPC capacity problem (rate limit / provider outage) rather than a contract error? */
export const isRpcBusy = (e: any) => /429|rate limit|retry limit|too many requests|ECONNRESET|ETIMEDOUT|SERVER_ERROR/i.test(String(e?.message || e?.code || ""));

/** Wrap a failed on-chain operation. Contract `require` messages are surfaced verbatim. */
export function chainError(op: string, error: any, code = "BLOCKCHAIN_ERROR"): AppError {
  if (error instanceof AppError) return error;
  const gasUsed = error?.receipt?.gasUsed ? BigInt(error.receipt.gasUsed) : null;
  const gasLimit = error?.transaction?.gasLimit ? BigInt(error.transaction.gasLimit) : null;
  if (gasUsed !== null && gasLimit !== null && gasUsed >= gasLimit) {
    return new AppError(`Blockchain ${op} ran out of gas (gasUsed: ${gasUsed})`, 500, "OUT_OF_GAS");
  }
  const reason = revertReason(error);
  const insufficientFunds = /insufficient funds|low gas|exceeds the balance/i.test(String(reason));
  logger.error(`Blockchain ${op} failed: ${reason}`);
  return new AppError(
    `Blockchain ${op} failed: ${reason}`,
    insufficientFunds ? 503 : 500,
    insufficientFunds ? "INSUFFICIENT_GAS_FUNDS" : code,
  );
}
