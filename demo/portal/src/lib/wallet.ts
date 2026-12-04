import { BrowserProvider, Contract, JsonRpcSigner, ethers } from 'ethers';
import { useCallback, useEffect, useState } from 'react';

declare global {
  interface Window { ethereum?: any }
}

export const hasMetaMask = () => typeof window !== 'undefined' && !!window.ethereum;

export const SETTLEMENT_ABI = [
  'function DAO_MEMBER() view returns (bytes32)',
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function assignRole(bytes32 _role, address _account)',
  'function removeRole(bytes32 _role, address _account)',
  'function voteOnDeposit(string _referenceId, bool _approve, string _comment)',
  'function voteOnWithdrawal(string _referenceId, bool _approve, string _comment)',
];
export const KYC_ABI = [
  'function hasRole(bytes32 role, address account) view returns (bool)',
  'function grantRole(bytes32 role, address account)',
];
export const CLAIM_ISSUER_ROLE = ethers.id('CLAIM_ISSUER_ROLE');

export const short = (v?: string | null, a = 6, b = 4) => (v ? `${v.slice(0, a + 2)}…${v.slice(-b)}` : '—');
export const sameAddr = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

const toHex = (n: number) => '0x' + n.toString(16);

/** Ask MetaMask to be on `chainId`, adding Sepolia if it is unknown. */
export async function ensureChain(chainId: number) {
  const eth = window.ethereum;
  const current = Number(await eth.request({ method: 'eth_chainId' }));
  if (current === chainId) return;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chainId) }] });
  } catch (e: any) {
    if (e?.code === 4902 && chainId === 11155111) {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: toHex(chainId), chainName: 'Sepolia', nativeCurrency: { name: 'Sepolia ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://ethereum-sepolia-rpc.publicnode.com'], blockExplorerUrls: ['https://sepolia.etherscan.io'] }],
      });
    } else throw e;
  }
}

export interface WalletState {
  address: string | null;
  chainId: number | null;
  connecting: boolean;
  error: string | null;
  connect: () => Promise<string | null>;
  signer: () => Promise<JsonRpcSigner>;
  signMessage: (m: string) => Promise<string>;
}

/** MetaMask connection: current account follows the wallet; nothing is stored. */
export function useWallet(): WalletState {
  const [address, setAddress] = useState<string | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!hasMetaMask()) return;
    const eth = window.ethereum;
    eth.request({ method: 'eth_accounts' }).then((a: string[]) => setAddress(a[0] ? ethers.getAddress(a[0]) : null)).catch(() => {});
    eth.request({ method: 'eth_chainId' }).then((c: string) => setChainId(Number(c))).catch(() => {});
    const onAccounts = (a: string[]) => setAddress(a[0] ? ethers.getAddress(a[0]) : null);
    const onChain = (c: string) => setChainId(Number(c));
    eth.on?.('accountsChanged', onAccounts);
    eth.on?.('chainChanged', onChain);
    return () => { eth.removeListener?.('accountsChanged', onAccounts); eth.removeListener?.('chainChanged', onChain); };
  }, []);

  const connect = useCallback(async () => {
    setError(null);
    if (!hasMetaMask()) { setError('MetaMask is not installed. Install the MetaMask extension and reload.'); return null; }
    setConnecting(true);
    try {
      const accounts: string[] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      const a = ethers.getAddress(accounts[0]);
      setAddress(a);
      setChainId(Number(await window.ethereum.request({ method: 'eth_chainId' })));
      return a;
    } catch (e: any) {
      setError(e?.code === 4001 ? 'Connection request was rejected in MetaMask.' : e?.message || 'Could not connect');
      return null;
    } finally { setConnecting(false); }
  }, []);

  const signer = useCallback(async () => new BrowserProvider(window.ethereum).getSigner(), []);
  const signMessage = useCallback(async (m: string) => (await new BrowserProvider(window.ethereum).getSigner()).signMessage(m), []);

  return { address, chainId, connecting, error, connect, signer, signMessage };
}

export const contractAt = (address: string, abi: string[], s: JsonRpcSigner) => new Contract(address, abi, s);

/** Friendly text for a MetaMask / ethers failure. */
export function walletError(e: any): string {
  if (e?.code === 'ACTION_REJECTED' || e?.code === 4001) return 'You rejected the request in MetaMask.';
  return e?.reason || e?.shortMessage || e?.info?.error?.message || e?.message || 'Wallet error';
}

export const sha256File = async (file: File) =>
  '0x' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
