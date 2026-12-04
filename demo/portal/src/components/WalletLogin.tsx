import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import { WalletState, short, walletError } from '../lib/wallet';
import { Role } from '../lib/session';
import { Btn, Notice } from './ui';

export interface LoginResult { token: string; address: string; profile: Record<string, any>; expiresIn: number }

/** Sign-in with a wallet signature: connect → sign the server's one-time message → role is verified server-side. */
export function WalletLogin({ role, wallet, onLogin, children }: { role: Role; wallet: WalletState; onLogin: (r: LoginResult) => void; children?: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);

  const signIn = async () => {
    if (!wallet.address) return;
    setBusy(true); setErr(null); setCode(null);
    try {
      const { message } = await api<{ message: string }>('POST', '/auth/nonce', { body: { address: wallet.address } });
      const signature = await wallet.signMessage(message);
      onLogin(await api<LoginResult>('POST', '/auth/login', { body: { address: wallet.address, signature, role } }));
    } catch (e: any) {
      setErr(e instanceof ApiError ? e.message : walletError(e));
      if (e instanceof ApiError) setCode(e.code);
    } finally { setBusy(false); }
  };

  return (
    <div className="login">
      {!wallet.address ? (
        <>
          <p className="muted">Connect MetaMask to continue.</p>
          <Btn variant="primary" busy={wallet.connecting} onClick={wallet.connect}>🦊 Connect MetaMask</Btn>
          {wallet.error && <Notice kind="bad">{wallet.error}</Notice>}
        </>
      ) : (
        <>
          <p>Connected wallet <b className="mono">{short(wallet.address, 8, 6)}</b></p>
          {children}
          <Btn variant="primary" busy={busy} onClick={signIn}>Sign in with this wallet</Btn>
          <p className="muted small">You will be asked to sign a message. It costs no gas and sends no transaction.</p>
          {err && <Notice kind="bad"><b>{code ? code.replace(/_/g, ' ') : 'Sign-in failed'}</b><br />{err}</Notice>}
        </>
      )}
    </div>
  );
}
