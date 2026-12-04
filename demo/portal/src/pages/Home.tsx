import { api, API_URL, healthUrl, EXPLORER } from '../lib/api';
import { usePoll } from '../lib/hooks';
import { Card, Notice } from '../components/ui';
import type { Route } from '../App';

interface DaoConfig { quorum: number; activeMembers: number; quorumReachable: boolean; settlementAddress: string; chainId: number }

export function Home({ go }: { go: (r: Route) => void }) {
  const health = usePoll(async () => (await fetch(healthUrl())).ok, 10000);
  const cfg = usePoll(() => api<DaoConfig>('GET', '/dao/config', { quiet: true }), 10000);
  const apiUp = !!health.data && !cfg.error;
  const c = cfg.data;

  const steps: { n: number; who: string; title: string; text: string; go?: Route; state: 'ok' | 'now' | 'todo'; note?: string }[] = [
    { n: 1, who: 'Setup', title: 'Backend and wallet ready', text: 'API running, MetaMask on Sepolia, every wallet funded with a little Sepolia ETH for gas.', state: apiUp ? 'ok' : 'now', note: apiUp ? 'API reachable' : `Cannot reach ${API_URL}` },
    { n: 2, who: 'Admin', title: 'Check setup and add DAO members', text: 'Sign in with the contract admin wallet, verify operator roles, then add at least a quorum of DAO members (grants DAO_MEMBER on-chain).', go: 'admin', state: c ? (c.quorumReachable ? 'ok' : 'now') : 'todo', note: c ? `${c.activeMembers} member(s) · quorum ${c.quorum}` : undefined },
    { n: 3, who: 'Client', title: 'Onboard a company wallet', text: 'Connect a client wallet, register the company and wait. The wallet shows PENDING until the DAO whitelists it.', go: 'client', state: 'todo' },
    { n: 4, who: 'DAO member', title: 'Whitelist the client wallet', text: 'Sign in as a DAO member, review the queue and approve with a KYC evidence file. This runs registerPartner + setIdentity on-chain.', go: 'dao', state: 'todo' },
    { n: 5, who: 'Client', title: 'Sign in, then deposit', text: 'Once ACTIVE the client signs in with the wallet, records a deposit with its bank reference and proof, and submits it for DAO approval.', go: 'client', state: 'todo' },
    { n: 6, who: 'DAO member', title: 'Vote on the deposit (quorum)', text: 'Each member reviews the evidence and votes from their own wallet. At quorum the contract mints.', go: 'dao', state: 'todo' },
    { n: 7, who: 'Client', title: 'Transfer or withdraw', text: 'Transfer a settlement to another approved partner, or withdraw: lock → payout proof → DAO votes → burn (or release).', go: 'client', state: 'todo' },
  ];

  return (
    <>
      <div className="hero">
        <h1>VittaGems test portal</h1>
        <p>Walk the whole settlement flow with real MetaMask wallets and real Sepolia transactions: admin setup, client onboarding, DAO whitelisting, deposits, DAO votes, transfers and withdrawals.</p>
      </div>

      {!apiUp && <Notice kind="bad">The Settlement API is not reachable at <code>{API_URL}</code>. Start it with <code>npm run dev</code> in the backend folder, or fix <code>VITE_API_URL</code> in <code>demo/portal/.env</code>.</Notice>}

      <div className="grid g3">
        <Card className="portal-card"><div className="ico">🛠️</div><h3>Admin portal</h3><p className="muted">Contract admin. Checks operator roles and adds or removes DAO members (assignRole on-chain).</p><button className="btn primary" onClick={() => go('admin')}>Open</button></Card>
        <Card className="portal-card"><div className="ico">🏢</div><h3>Client portal</h3><p className="muted">Onboard a wallet, track DAO whitelisting, then deposit, transfer and withdraw.</p><button className="btn primary" onClick={() => go('client')}>Open</button></Card>
        <Card className="portal-card"><div className="ico">🗳️</div><h3>DAO member portal</h3><p className="muted">Whitelist wallets and vote on deposits and withdrawals, signing each vote in MetaMask.</p><button className="btn primary" onClick={() => go('dao')}>Open</button></Card>
      </div>

      <Card title="Step-by-step test guide" sub="Follow in order. Use a different MetaMask account for each role.">
        <div className="tbl-wrap">
          {steps.map((s) => (
            <div className="check" key={s.n}>
              <span className={`ic ${s.state === 'ok' ? 'ok' : s.state === 'now' ? 'wait' : 'no'}`} style={s.state === 'todo' ? { background: '#eceef5', color: '#6b7390' } : undefined}>{s.state === 'ok' ? '✓' : s.n}</span>
              <div className="grow"><b>{s.who}: {s.title}</b><div className="muted">{s.text}</div>{s.note && <small className="muted">{s.note}</small>}</div>
              {s.go && <button className="btn" onClick={() => go(s.go!)}>Go →</button>}
            </div>
          ))}
        </div>
      </Card>

      {c && (
        <Card title="Connected deployment">
          <div className="row"><span className="muted">Chain</span><b>{c.chainId}</b><span className="muted">Settlement contract</span><a className="tx" href={`${EXPLORER}/address/${c.settlementAddress}`} target="_blank" rel="noreferrer">{c.settlementAddress}</a></div>
        </Card>
      )}
    </>
  );
}
