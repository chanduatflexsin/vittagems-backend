import { useState } from 'react';
import { api } from '../lib/api';
import { usePoll } from '../lib/hooks';
import { useSession } from '../lib/session';
import { WalletState, SETTLEMENT_ABI, KYC_ABI, CLAIM_ISSUER_ROLE, contractAt, ensureChain, sameAddr, short, walletError } from '../lib/wallet';
import { WalletLogin } from '../components/WalletLogin';
import { AddrLink, Badge, Btn, Card, Empty, Field, Notice, Tabs } from '../components/ui';
import { toast } from '../lib/toast';
import { ethers } from 'ethers';

interface System {
  chainId: number; settlementAddress: string; kycRegistryAddress: string;
  operator: { address: string; TREASURY_ADMIN: boolean; SETTLEMENT_AGENT: boolean };
  kycIssuer: { address: string; CLAIM_ISSUER_ROLE: boolean };
  roles: { DAO_MEMBER: string; SETTLEMENT_AGENT: string; TREASURY_ADMIN: string };
  dao: { quorum: number; activeMembers: number; quorumReachable: boolean; depositWindowSeconds: number; withdrawalWindowSeconds: number; extensionSeconds: number; maxExtensions: number };
}
interface Member { memberId: string; name: string; walletAddress: string; isActive: boolean; hasDaoRoleOnChain: boolean; createdAt: string }

export function Admin({ wallet }: { wallet: WalletState }) {
  const { session, set, clear } = useSession('ADMIN');
  const [tab, setTab] = useState<'setup' | 'members'>('setup');
  const token = session?.token ?? null;

  if (!session) {
    return (
      <>
        <div className="page-h"><div><h1>Admin portal</h1><p className="muted">Step 1 · Only the contract admin (holder of DEFAULT_ADMIN_ROLE) can sign in. Admins verify the deployment and add DAO members.</p></div></div>
        <Card><WalletLogin role="ADMIN" wallet={wallet} onLogin={set} /></Card>
      </>
    );
  }
  const mismatch = wallet.address && !sameAddr(wallet.address, session.address);

  return (
    <>
      <div className="page-h">
        <div><h1>Admin portal</h1><p className="muted">Signed in as <span className="mono">{short(session.address, 8, 6)}</span> (contract admin)</p></div>
        <Btn onClick={clear}>Sign out</Btn>
      </div>
      {mismatch && <Notice kind="warn">MetaMask is now on a different account ({short(wallet.address!)}). On-chain actions below are sent from the <b>currently selected</b> MetaMask account; switch back to the admin wallet.</Notice>}
      <Tabs tabs={[{ id: 'setup', label: 'Deployment setup' }, { id: 'members', label: 'DAO members' }]} value={tab} onChange={setTab} />
      {tab === 'setup' ? <Setup token={token!} wallet={wallet} /> : <Members token={token!} wallet={wallet} />}
    </>
  );
}

function useSys(token: string) {
  return usePoll(() => api<System>('GET', '/admin/system', { token, quiet: true }), 10000, [token]);
}

async function adminSigner(wallet: WalletState, chainId: number) {
  await ensureChain(chainId);
  return wallet.signer();
}

function Setup({ token, wallet }: { token: string; wallet: WalletState }) {
  const sys = useSys(token);
  const [busy, setBusy] = useState<string | null>(null);
  const s = sys.data;

  const grant = async (label: string, run: () => Promise<{ hash: string; wait: () => Promise<unknown> }>) => {
    setBusy(label);
    try {
      toast(`Confirm "${label}" in MetaMask…`);
      const tx = await run();
      toast('Transaction sent. Waiting for confirmation…');
      await tx.wait();
      toast(`${label}: confirmed`, 'good');
      sys.reload();
    } catch (e: any) { toast(walletError(e), 'bad'); } finally { setBusy(null); }
  };

  const grantSettlement = (role: 'TREASURY_ADMIN' | 'SETTLEMENT_AGENT') => grant(`Grant ${role} to operator`, async () => {
    const c = contractAt(s!.settlementAddress, SETTLEMENT_ABI, await adminSigner(wallet, s!.chainId));
    return c.assignRole(s!.roles[role], s!.operator.address);
  });
  const grantIssuer = () => grant('Grant CLAIM_ISSUER_ROLE to KYC issuer', async () => {
    const c = contractAt(s!.kycRegistryAddress, KYC_ABI, await adminSigner(wallet, s!.chainId));
    return c.grantRole(CLAIM_ISSUER_ROLE, s!.kycIssuer.address);
  });

  if (sys.error) return <Notice kind="bad">{sys.error}</Notice>;
  if (!s) return <Empty>Loading deployment…</Empty>;

  const Row = ({ ok, title, detail, action }: { ok: boolean; title: string; detail?: React.ReactNode; action?: React.ReactNode }) => (
    <div className="check"><span className={`ic ${ok ? 'ok' : 'no'}`}>{ok ? '✓' : '✗'}</span><div className="grow"><b>{title}</b><div className="muted">{detail}</div></div>{!ok && action}</div>
  );

  return (
    <>
      <Card title="Deployment" sub="What the backend is wired to. Everything below is read live from the chain.">
        <div className="check"><div className="grow"><b>Chain</b></div><span>{s.chainId}</span></div>
        <div className="check"><div className="grow"><b>Settlement contract</b></div><AddrLink a={s.settlementAddress} /></div>
        <div className="check"><div className="grow"><b>KYC registry</b></div><AddrLink a={s.kycRegistryAddress} /></div>
      </Card>
      <Card title="Operator and issuer wallets" sub="Server-side wallets that send registerPartner, transfer, lock and KYC transactions. They need roles and gas.">
        <Row ok={s.operator.TREASURY_ADMIN} title="Operator has TREASURY_ADMIN" detail={<>Operator <AddrLink a={s.operator.address} />: registerPartner, withdrawal admin calls</>}
          action={<Btn variant="primary" busy={busy !== null} onClick={() => grantSettlement('TREASURY_ADMIN')}>Grant (MetaMask)</Btn>} />
        <Row ok={s.operator.SETTLEMENT_AGENT} title="Operator has SETTLEMENT_AGENT" detail="Needed for partner-to-partner transfers"
          action={<Btn variant="primary" busy={busy !== null} onClick={() => grantSettlement('SETTLEMENT_AGENT')}>Grant (MetaMask)</Btn>} />
        <Row ok={s.kycIssuer.CLAIM_ISSUER_ROLE} title="KYC issuer has CLAIM_ISSUER_ROLE" detail={<>Issuer <AddrLink a={s.kycIssuer.address} />: setIdentity / revokeIdentity</>}
          action={<Btn variant="primary" busy={busy !== null} onClick={grantIssuer}>Grant (MetaMask)</Btn>} />
        <p className="muted small">Grant buttons send a real transaction from the connected admin wallet (it must be admin of that contract and hold gas).</p>
      </Card>
      <Card title="DAO configuration (on-chain)">
        <div className="check"><span className={`ic ${s.dao.quorumReachable ? 'ok' : 'no'}`}>{s.dao.quorumReachable ? '✓' : '✗'}</span><div className="grow"><b>{s.dao.activeMembers} active member(s), quorum {s.dao.quorum}</b><div className="muted">{s.dao.quorumReachable ? 'Quorum can be reached.' : 'Add more DAO members (DAO members tab) before testing votes.'}</div></div></div>
        <div className="check"><div className="grow"><b>Voting windows</b></div><span>deposit {Math.round(s.dao.depositWindowSeconds / 60)} min · withdrawal {Math.round(s.dao.withdrawalWindowSeconds / 60)} min · {s.dao.maxExtensions} extension(s) × {Math.round(s.dao.extensionSeconds / 60)} min</span></div>
      </Card>
    </>
  );
}

function Members({ token, wallet }: { token: string; wallet: WalletState }) {
  const sys = useSys(token);
  const list = usePoll(() => api<Member[]>('GET', '/admin/dao-members', { token, quiet: true }), 8000, [token]);
  const [name, setName] = useState('');
  const [addr, setAddr] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const s = sys.data;

  const add = async () => {
    setErr(null);
    if (!name.trim()) return setErr('Enter a name for the member.');
    if (!ethers.isAddress(addr)) return setErr('Enter a valid wallet address.');
    if (!s) return setErr('Deployment info not loaded yet.');
    const address = ethers.getAddress(addr);
    try {
      const signer = await adminSigner(wallet, s.chainId);
      const c = contractAt(s.settlementAddress, SETTLEMENT_ABI, signer);
      setStep('Checking whether the wallet already holds DAO_MEMBER on-chain…');
      if (!(await c.hasRole(s.roles.DAO_MEMBER, address))) {
        setStep('Confirm assignRole(DAO_MEMBER) in MetaMask…');
        const tx = await c.assignRole(s.roles.DAO_MEMBER, address);
        setStep('Waiting for the role transaction to confirm…');
        await tx.wait();
        toast('DAO_MEMBER granted on-chain', 'good');
      }
      setStep('Registering the member with the API…');
      await api('POST', '/admin/dao-members', { token, body: { name: name.trim(), walletAddress: address } });
      toast(`${name.trim()} added as a DAO member`, 'good');
      setName(''); setAddr(''); list.reload(); sys.reload();
    } catch (e: any) { setErr(e?.status ? e.message : walletError(e)); } finally { setStep(null); }
  };

  const remove = async (m: Member) => {
    if (!s || !confirm(`Remove ${m.name}? This revokes DAO_MEMBER on-chain (MetaMask) and deactivates the member.`)) return;
    try {
      const c = contractAt(s.settlementAddress, SETTLEMENT_ABI, await adminSigner(wallet, s.chainId));
      if (await c.hasRole(s.roles.DAO_MEMBER, m.walletAddress)) {
        toast('Confirm removeRole in MetaMask…');
        await (await c.removeRole(s.roles.DAO_MEMBER, m.walletAddress)).wait();
      }
      await api('DELETE', `/admin/dao-members/${m.memberId}`, { token });
      toast(`${m.name} removed`, 'good'); list.reload(); sys.reload();
    } catch (e: any) { toast(e?.status ? e.message : walletError(e), 'bad'); }
  };

  return (
    <>
      <Card title="Add a DAO member" sub="Two steps in one click: grant DAO_MEMBER on-chain from your admin wallet (MetaMask), then register the member with the API.">
        <div className="form">
          <Field label="Member name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Priya (Compliance)" /></Field>
          <Field label="Member wallet address" hint="The member signs in and votes from this wallet."><input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x…" /></Field>
          <div><Btn variant="primary" busy={!!step} onClick={add}>Grant role &amp; add member</Btn></div>
        </div>
        {step && <Notice kind="info">{step}</Notice>}
        {err && <Notice kind="bad">{err}</Notice>}
        {s && <p className="muted small">Quorum is {s.dao.quorum}: add at least that many members, each with a funded wallet.</p>}
      </Card>
      <Card title="DAO members" right={s && <Badge s={s.dao.quorumReachable ? 'OK' : 'PENDING'} label={`${s.dao.activeMembers} / quorum ${s.dao.quorum}`} />}>
        {list.error && <Notice kind="bad">{list.error}</Notice>}
        {!list.data?.length ? <Empty>No DAO members yet.</Empty> : (
          <div className="tbl-wrap"><table>
            <thead><tr><th>Name</th><th>Wallet</th><th>DAO_MEMBER on-chain</th><th>Status</th><th /></tr></thead>
            <tbody>{list.data.map((m) => (
              <tr key={m.memberId}>
                <td><b>{m.name}</b></td><td><AddrLink a={m.walletAddress} /></td>
                <td><Badge s={m.hasDaoRoleOnChain ? 'OK' : 'FAILED'} label={m.hasDaoRoleOnChain ? 'yes' : 'no'} /></td>
                <td><Badge s={m.isActive ? 'ACTIVE' : 'REVOKED'} label={m.isActive ? 'active' : 'removed'} /></td>
                <td>{m.isActive && <Btn variant="danger" className="sm" onClick={() => remove(m)}>Remove</Btn>}</td>
              </tr>))}</tbody>
          </table></div>
        )}
      </Card>
    </>
  );
}

