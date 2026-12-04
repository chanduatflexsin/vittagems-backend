import { useEffect, useState } from 'react';
import { ApiLogButton } from './components/ApiLog';
import { useToasts } from './lib/toast';
import { useWallet, short } from './lib/wallet';
import { Home } from './pages/Home';
import { Admin } from './pages/Admin';
import { Client } from './pages/Client';
import { Dao } from './pages/Dao';

export type Route = 'home' | 'admin' | 'client' | 'dao';
const ROUTES: { id: Route; label: string }[] = [
  { id: 'home', label: 'Start here' }, { id: 'admin', label: '1 · Admin' }, { id: 'client', label: '2 · Client' }, { id: 'dao', label: '3 · DAO member' },
];
const fromHash = (): Route => { const h = location.hash.replace('#/', ''); return (['home', 'admin', 'client', 'dao'] as string[]).includes(h) ? (h as Route) : 'home'; };

export function App() {
  const [route, setRoute] = useState<Route>(fromHash());
  const wallet = useWallet();
  const toasts = useToasts();
  useEffect(() => { const f = () => setRoute(fromHash()); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  const go = (r: Route) => { location.hash = `#/${r}`; };

  return (
    <>
      <header className="topbar">
        <div className="brand">Vitta<span>Gems</span></div>
        <nav className="nav">{ROUTES.map((r) => <button key={r.id} className={route === r.id ? 'on' : ''} onClick={() => go(r.id)}>{r.label}</button>)}</nav>
        <div className="who">
          <span className={`dot-s ${wallet.address ? 'ok' : ''}`} />
          {wallet.address ? <span className="mono">{short(wallet.address, 6, 4)}{wallet.chainId ? ` · chain ${wallet.chainId}` : ''}</span> : <button className="btn" onClick={wallet.connect}>🦊 Connect</button>}
          <ApiLogButton />
        </div>
      </header>
      <main className="page">
        {route === 'home' && <Home go={go} />}
        {route === 'admin' && <Admin wallet={wallet} />}
        {route === 'client' && <Client wallet={wallet} />}
        {route === 'dao' && <Dao wallet={wallet} />}
      </main>
      <div className="toast-wrap">{toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}</div>
    </>
  );
}
