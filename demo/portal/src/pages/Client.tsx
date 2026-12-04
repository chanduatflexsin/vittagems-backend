import { useState } from 'react';
import { ACCEPT, api, ApiError, uploadDoc } from '../lib/api';
import { countdown, usePoll, useTick } from '../lib/hooks';
import { useSession } from '../lib/session';
import { WalletState, sameAddr, short, walletError } from '../lib/wallet';
import { WalletLogin } from '../components/WalletLogin';
import { AddrLink, Badge, Btn, Card, Empty, Field, Mono, Notice, Stat, Steps, Tabs, TxLink, VoteBar } from '../components/ui';
import { toast } from '../lib/toast';

interface Onboarding {
  address: string; registered: boolean; status: 'NOT_REGISTERED' | 'PENDING' | 'ACTIVE' | 'REJECTED' | 'REVOKED';
  companyName?: string; reason?: string | null; decidedBy?: string | null; decidedAt?: string | null;
  onChain?: { registerTxHash?: string | null; kycTxHash?: string | null; kycValidUntil?: string | null; kycClaimsHash?: string | null };
}

export function Client({ wallet }: { wallet: WalletState }) {
  const { session, set, clear } = useSession('CLIENT');
  if (session) {
    return (
      <>
        <div className="page-h">
          <div><h1>{session.profile.name}</h1><p className="muted">Client portal · signed in as <span className="mono">{short(session.address, 8, 6)}</span></p></div>
          <Btn onClick={clear}>Sign out</Btn>
        </div>
        {wallet.address && !sameAddr(wallet.address, session.address) && <Notice kind="warn">MetaMask is on a different account than this session. Client actions use your session, not MetaMask, so everything still works.</Notice>}
        <Dashboard token={session.token} me={session.address} onExpired={clear} />
      </>
    );
  }
  return <Onboarding wallet={wallet} onLogin={set} />;
}

/* ───────────────────────── onboarding ───────────────────────── */

function Onboarding({ wallet, onLogin }: { wallet: WalletState; onLogin: (r: any) => void }) {
  const addr = wallet.address;
  const status = usePoll<Onboarding | null>(() => (addr ? api<Onboarding>('GET', `/onboarding/status/${addr}`, { quiet: true }) : Promise.resolve(null)), 6000, [addr]);
  const st = status.data;
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const current = !addr ? 0 : !st || st.status === 'NOT_REGISTERED' ? 1 : st.status === 'ACTIVE' ? 3 : 2;

  const register = async () => {
    if (!addr) return;
    setBusy(true); setErr(null);
    try {
      const { message } = await api<{ message: string }>('POST', '/auth/nonce', { body: { address: addr } });
      toast('Sign the ownership message in MetaMask (no gas)…');
      const signature = await wallet.signMessage(message);
      await api('POST', '/onboarding/register', { body: { name: name || st?.companyName, address: addr, signature } });
      toast('Registered. Waiting for DAO whitelisting.', 'good');
      status.reload();
    } catch (e: any) { setErr(e instanceof ApiError ? e.message : walletError(e)); } finally { setBusy(false); }
  };

  return (
    <>
      <div className="page-h"><div><h1>Client portal</h1><p className="muted">Step 2 · Onboard your company wallet. You can sign in once a DAO member whitelists it.</p></div></div>
      <div className="grid g2">
        <Card title="Onboarding progress">
          <Steps current={current} steps={[
            { label: 'Connect wallet', sub: 'Your settlement wallet in MetaMask' },
            { label: 'Register company', sub: 'Sign a message to prove you own the wallet' },
            { label: 'DAO whitelisting', sub: st?.status === 'PENDING' ? 'Pending — a DAO member must approve with KYC evidence' : 'A DAO member registers the wallet and attests KYC on-chain' },
            { label: 'Sign in', sub: 'Use the same wallet to access your dashboard' },
          ]} />
        </Card>
        <Card title="Your status">
          {!addr && (<><p className="muted">Connect the wallet your company will settle with.</p><Btn variant="primary" busy={wallet.connecting} onClick={wallet.connect}>🦊 Connect MetaMask</Btn>{wallet.error && <Notice kind="bad">{wallet.error}</Notice>}</>)}

          {addr && status.error && <Notice kind="bad">{status.error}</Notice>}

          {addr && st && st.status === 'NOT_REGISTERED' && (
            <>
              <p>Wallet <b className="mono">{short(addr, 8, 6)}</b> is not registered yet.</p>
              <Field label="Company name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="XPZ Corp" /></Field>
              <p style={{ marginTop: 10 }}><Btn variant="primary" busy={busy} disabled={!name.trim()} onClick={register}>Register &amp; sign</Btn></p>
              <p className="muted small">Signing proves you control this wallet. It costs no gas.</p>
            </>
          )}

          {addr && st?.status === 'PENDING' && (
            <>
              <Notice kind="warn"><b>PENDING</b> — waiting for a DAO member to whitelist <b>{st.companyName}</b>. This page refreshes automatically.</Notice>
              <p className="muted small">Next: open the DAO portal with a DAO member wallet and approve this wallet (registerPartner + setIdentity run on-chain).</p>
            </>
          )}

          {addr && st && (st.status === 'REJECTED' || st.status === 'REVOKED') && (
            <>
              <Notice kind="bad"><b>{st.status}</b>{st.reason ? ` — ${st.reason}` : ''}{st.decidedBy ? ` (by ${st.decidedBy})` : ''}</Notice>
              <Field label="Company name"><input value={name || st.companyName || ''} onChange={(e) => setName(e.target.value)} /></Field>
              <p style={{ marginTop: 10 }}><Btn variant="primary" busy={busy} onClick={register}>Re-apply &amp; sign</Btn></p>
            </>
          )}

          {addr && st?.status === 'ACTIVE' && (
            <>
              <Notice kind="good"><b>ACTIVE</b> — {st.companyName} is whitelisted{st.decidedBy ? ` by ${st.decidedBy}` : ''}. Sign in to continue.</Notice>
              <div className="muted small">registerPartner <TxLink hash={st.onChain?.registerTxHash} /> · KYC attestation <TxLink hash={st.onChain?.kycTxHash} />{st.onChain?.kycValidUntil && <> · valid until {new Date(st.onChain.kycValidUntil).toLocaleDateString()}</>}</div>
              <div style={{ marginTop: 12 }}><WalletLogin role="CLIENT" wallet={wallet} onLogin={onLogin} /></div>
            </>
          )}
          {err && <Notice kind="bad">{err}</Notice>}
        </Card>
      </div>
    </>
  );
}

/* ───────────────────────── dashboard ───────────────────────── */

type Tab = 'overview' | 'deposits' | 'transfer' | 'withdraw' | 'wallets' | 'activity';

function Dashboard({ token, me, onExpired }: { token: string; me: string; onExpired: () => void }) {
  const [tab, setTab] = useState<Tab>('overview');
  const ov = usePoll<any>(async () => {
    try { return await api('GET', '/client/overview', { token, quiet: true }); }
    catch (e: any) { if (e.status === 401) onExpired(); throw e; }
  }, 7000, [token]);
  useTick(1000);
  const o = ov.data;
  if (ov.error && !o) return <Notice kind="bad">{ov.error}</Notice>;
  if (!o) return <Empty>Loading…</Empty>;

  const mine = (o.settlements as any[]).filter((s) => sameAddr(s.partner, me));
  const awaiting = o.deposits.filter((d: any) => d.status === 'PENDING_MINT_APPROVAL').length;

  return (
    <>
      <Tabs value={tab} onChange={setTab} tabs={[
        { id: 'overview', label: 'Overview' }, { id: 'deposits', label: 'Deposits', badge: awaiting }, { id: 'transfer', label: 'Transfer' },
        { id: 'withdraw', label: 'Withdraw' }, { id: 'wallets', label: 'Wallets' }, { id: 'activity', label: 'Activity' },
      ]} />
      {tab === 'overview' && <Overview o={o} mine={mine} go={setTab} />}
      {tab === 'deposits' && <Deposits o={o} token={token} me={me} reload={ov.reload} />}
      {tab === 'transfer' && <Transfer o={o} mine={mine} token={token} me={me} reload={ov.reload} />}
      {tab === 'withdraw' && <Withdraw o={o} mine={mine} token={token} me={me} reload={ov.reload} />}
      {tab === 'wallets' && <Wallets o={o} token={token} reload={ov.reload} />}
      {tab === 'activity' && <Activity o={o} />}
    </>
  );
}

const idem = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const run = async (fn: () => Promise<unknown>, ok: string, after: () => void) => {
  try { await fn(); toast(ok, 'good'); after(); } catch (e: any) { toast(e.message, 'bad'); }
};

function Overview({ o, mine, go }: { o: any; mine: any[]; go: (t: Tab) => void }) {
  const minted = o.deposits.filter((d: any) => d.status === 'MINTED').reduce((a: number, d: any) => a + Number(d.amount), 0);
  const firstDeposit = o.deposits.length === 0;
  return (
    <>
      <div className="grid g4">
        <Stat label="Deposits" value={o.deposits.length} sub={`${o.deposits.filter((d: any) => d.status === 'PENDING_MINT_APPROVAL').length} awaiting DAO`} />
        <Stat label="Minted on-chain" value={minted.toLocaleString()} />
        <Stat label="Settlements you hold" value={mine.length} />
        <Stat label="Withdrawals" value={o.withdrawals.length} sub={`${o.withdrawals.filter((w: any) => w.status === 'SETTLED').length} settled`} />
      </div>
      <Card title="What to do next">
        {firstDeposit ? <p>Record your first deposit: <button className="btn primary" onClick={() => go('deposits')}>Go to Deposits →</button></p> : (
          <div className="hsteps">
            <div className={o.deposits.length ? 'done' : 'now'}>① Record deposit + proof</div>
            <div className={o.deposits.some((d: any) => d.status !== 'PENDING_VERIFICATION') ? 'done' : 'now'}>② Submit to DAO</div>
            <div className={minted ? 'done' : 'now'}>③ DAO votes → minted</div>
            <div className={o.withdrawals.length || o.transactions.some((t: any) => t.type === 'TRANSFER') ? 'done' : minted ? 'now' : ''}>④ Transfer or withdraw</div>
          </div>
        )}
      </Card>
      <Card title="Your settlements (read live from the contract)">
        {!mine.length ? <Empty>No settlements yet. They appear once the DAO approves a deposit.</Empty> : (
          <div className="tbl-wrap"><table><thead><tr><th>Reference</th><th>Amount</th><th>On-chain status</th><th>Corridor</th></tr></thead>
            <tbody>{mine.map((s) => <tr key={s.referenceId}><td><b>{s.referenceId}</b></td><td>{Number(s.amount).toLocaleString()}</td><td><Badge s={s.status} /></td><td>{s.corridor}</td></tr>)}</tbody></table></div>
        )}
      </Card>
    </>
  );
}

function Verification({ v }: { v: any }) {
  if (!v) return null;
  return (
    <div className="small">
      {v.state === 'PENDING' ? (<><VoteBar f={v.votesFor} a={v.votesAgainst} q={v.quorumRequired || 2} /> {v.votesFor}/{v.quorumRequired} approvals · closes in {countdown(v.expiresAt)}{v.awaitingPayoutProof && <div className="muted">Voting opens after you submit the payout proof.</div>}</>)
        : <span className="muted">{v.resolutionMessage || v.state}</span>}
    </div>
  );
}

/**
 * File chooser: a real (transparent) <input> laid over the button, so it works in every browser and
 * with every click target, plus drag-and-drop on the surrounding zone via `dropProps`.
 */
function FilePick({ label, onFile, disabled }: { label: string; onFile: (f: File) => void; disabled?: boolean }) {
  return (
    <label className={`filebtn ${disabled ? 'off' : ''}`}>
      {label}
      <input type="file" accept={ACCEPT} disabled={disabled}
        onClick={(e) => { (e.target as HTMLInputElement).value = ''; }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (!f) return toast('The browser did not pass a file. Pick it again, or drag it onto the box.', 'bad');
          toast(`Selected ${f.name} (${Math.max(1, Math.round(f.size / 1024))} KB)`, 'info');
          onFile(f);
        }} />
    </label>
  );
}

const dropProps = (onFile: (f: File) => void) => ({
  onDragOver: (e: React.DragEvent) => { e.preventDefault(); },
  onDrop: (e: React.DragEvent) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) onFile(f); },
});

function Deposits({ o, token, me, reload }: { o: any; token: string; me: string; reload: () => void }) {
  const fresh = () => `DEP-${Date.now().toString().slice(-6)}`;
  const [f, setF] = useState({ ref: fresh(), amount: '100', bank: '', corridor: 'IN-IN' });
  const [file, setFile] = useState<File | null>(null);
  const [submitNow, setSubmitNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  /** Record → attach proof → (optionally) submit to the DAO, reporting each stage. */
  const create = async () => {
    setBusy(true); setErr(null);
    let depositId: string | null = null;
    try {
      setStage('Recording the deposit…');
      const d = await api<{ depositId: string }>('POST', '/deposits', { token, body: { amount: f.amount, currency: 'USD', referenceId: f.ref, bankReference: f.bank } });
      depositId = d.depositId;
      if (file) {
        setStage(`Uploading ${file.name}…`);
        await uploadDoc(`/deposits/${depositId}/documents`, file, token);
      }
      if (file && submitNow) {
        setStage('Submitting the proposal on-chain…');
        await api('POST', '/mint', { token, idem: idem(`mint-${f.ref}`), body: { amount: f.amount, referenceId: f.ref, toAddress: me, corridor: f.corridor } });
        toast('Submitted. The DAO can now vote on it.', 'good');
      } else {
        toast(file ? 'Deposit recorded with proof. Submit it to the DAO below.' : 'Deposit recorded. Attach the bank proof below, then submit it.', 'good');
      }
      setF({ ...f, ref: fresh(), bank: '' }); setFile(null);
    } catch (e: any) {
      setErr(`${stage ?? 'Failed'}: ${e.message}`);
      if (depositId) toast('The deposit was recorded; finish the remaining steps from its card below.', 'info');
    } finally { setBusy(false); setStage(null); reload(); }
  };

  return (
    <>
      <Card title="New deposit" sub="The fiat you received, with its real bank transfer reference (UTR) and the bank statement as proof. Nothing is minted until the DAO approves.">
        <div className="form">
          <Field label="Deposit reference" hint="Becomes the on-chain settlement key"><input value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} /></Field>
          <Field label="Amount (USD)"><input type="number" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label="Bank reference (UTR)"><input value={f.bank} onChange={(e) => setF({ ...f, bank: e.target.value })} placeholder="UTR-ICIC-554201" /></Field>
          <Field label="Corridor"><input value={f.corridor} onChange={(e) => setF({ ...f, corridor: e.target.value })} /></Field>
        </div>
        <div className="drop" {...dropProps(setFile)}>
          <FilePick label={file ? '📎 Change file' : '📎 Choose bank proof'} onFile={setFile} />
          {file ? <span><b>{file.name}</b> <span className="muted small">({Math.max(1, Math.round(file.size / 1024))} KB) · ready</span> <button className="btn ghost sm" onClick={() => setFile(null)}>✕</button></span>
            : <span className="muted small">…or drop a file here. Image, PDF, text/CSV, Word or Excel, up to 10 MB. Its SHA-256 is written on-chain.</span>}
        </div>
        <label className="row small" style={{ marginTop: 8 }}><input type="checkbox" checked={submitNow} onChange={(e) => setSubmitNow(e.target.checked)} /> Submit to the DAO right after uploading</label>
        <div className="row" style={{ marginTop: 10 }}>
          <Btn variant="primary" busy={busy} disabled={!f.ref || !f.amount || !f.bank} onClick={create}>{file ? (submitNow ? 'Record, upload & submit' : 'Record & upload') : 'Record deposit'}</Btn>
          {stage && <span className="muted">{stage}</span>}
        </div>
        {err && <Notice kind="bad">{err}</Notice>}
      </Card>

      <h3 style={{ margin: '6px 2px 0' }}>Your deposits</h3>
      {!o.deposits.length ? <Empty>No deposits yet.</Empty> : <div style={{ display: 'grid', gap: 12 }}>{o.deposits.map((d: any) => <DepositCard key={d.id} d={d} o={o} token={token} me={me} corridor={f.corridor} reload={reload} />)}</div>}
    </>
  );
}

function DepositCard({ d, o, token, me, corridor, reload }: { d: any; o: any; token: string; me: string; corridor: string; reload: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [justAdded, setJustAdded] = useState<string[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const v = d.verification;
  const mintTx = o.transactions.find((t: any) => t.depositId === d.id && t.type === 'MINT');
  const docs: { id?: string; filename: string; sha256?: string }[] = [...(d.Documents || [])];
  for (const n of justAdded) if (!docs.some((x) => x.filename === n)) docs.push({ filename: n }); // visible immediately, before the next refresh
  const editable = d.status === 'PENDING_VERIFICATION';
  const step = d.status === 'PENDING_VERIFICATION' ? (docs.length ? 2 : 1) : d.status === 'PENDING_MINT_APPROVAL' ? 3 : d.status === 'MINTED' ? 5 : 4;

  const upload = async (file?: File | null) => {
    if (!file) return;
    setBusy('upload'); setErr(null); setPicked(file.name);
    try {
      await uploadDoc(`/deposits/${d.id}/documents`, file, token);
      setJustAdded((a) => [...a, file.name]); toast(`Uploaded ${file.name}`, 'good'); reload();
    } catch (e: any) { setErr(`Upload failed: ${e.message}`); } finally { setBusy(null); }
  };
  const submit = async () => {
    setBusy('submit'); setErr(null);
    try {
      await api('POST', '/mint', { token, idem: idem(`mint-${d.referenceId}`), body: { amount: d.amount, referenceId: d.referenceId, toAddress: me, corridor } });
      toast('Submitted. The deposit proposal is going on-chain; the DAO can now vote.', 'good'); reload();
    } catch (e: any) { setErr(`Submit failed: ${e.message}`); } finally { setBusy(null); }
  };

  return (
    <div className="proposal">
      <div className="row"><b style={{ fontSize: 16 }}>{d.referenceId}</b><span>{Number(d.amount).toLocaleString()} {d.currency}</span><span className="muted mono">UTR {d.bankReference}</span><span style={{ marginLeft: 'auto' }}><Badge s={d.status} /></span></div>
      <div className="hsteps">
        {['Recorded', 'Bank proof', 'Submitted to DAO', 'DAO votes', 'Minted'].map((l, i) => <div key={l} className={i < step ? 'done' : i === step ? 'now' : ''}>{i < step ? '✓ ' : ''}{l}</div>)}
      </div>

      <div>
        <b className="small">Proof files</b>
        {docs.length ? docs.map((x, i) => <div key={i} className="small">📎 {x.filename}{x.sha256 && <span className="muted"> · sha256 {x.sha256.slice(0, 10)}…</span>}</div>) : <div className="muted small">No file attached yet.</div>}
        {editable && (
          <div className="drop" style={{ marginTop: 6 }} {...dropProps(upload)}>
            <FilePick disabled={busy !== null} label={busy === 'upload' ? 'Uploading…' : docs.length ? '＋ Add another file' : '📎 Upload bank proof'} onFile={upload} />
            <span className="muted small">{busy === 'upload' ? `Uploading ${picked ?? 'file'}…` : 'or drop a file here'}</span>
          </div>
        )}
      </div>

      {editable && (
        <div className="row">
          <Btn variant="primary" busy={busy === 'submit'} disabled={!docs.length || busy !== null} onClick={submit}>Submit to DAO</Btn>
          {!docs.length && <span className="muted small">Upload the bank proof first — the button unlocks once a file is attached.</span>}
        </div>
      )}
      {d.status === 'PENDING_MINT_APPROVAL' && <Verification v={v} />}
      {d.status !== 'PENDING_VERIFICATION' && d.status !== 'PENDING_MINT_APPROVAL' && v?.resolutionMessage && <div className="muted small">{v.resolutionMessage}</div>}
      <div className="small">{v?.requestTxHash && <>proposal <TxLink hash={v.requestTxHash} /> </>}{v?.executeTxHash && <>· mint <TxLink hash={v.executeTxHash} /></>}{d.proofHash && <> · proof <Mono v={d.proofHash} /></>}</div>
      {mintTx?.status === 'FAILED' && <Notice kind="bad">{mintTx.failureReason}</Notice>}
      {err && <Notice kind="bad">{err}</Notice>}
    </div>
  );
}

function Transfer({ o, mine, token, me, reload }: { o: any; mine: any[]; token: string; me: string; reload: () => void }) {
  const options = mine.filter((s) => s.status === 'MINTED');
  const [ref, setRef] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const sel = options.find((s) => s.referenceId === (ref || options[0]?.referenceId));
  const known = (o.wallets as any[]).filter((w) => w.status === 'ACTIVE' && !sameAddr(w.address, me));
  const send = async () => {
    if (!sel) return;
    setBusy(true);
    await run(() => api('POST', '/transfers', { token, idem: idem(`xfer-${sel.referenceId}`), body: { amount: sel.amount, fromAddress: me, toAddress: to.trim(), referenceId: sel.referenceId } }),
      'Transfer queued. The operator sends it on-chain.', reload);
    setBusy(false);
  };
  const xfers = o.transactions.filter((t: any) => t.type === 'TRANSFER');
  return (
    <>
      <Card title="Transfer a settlement" sub="Moves a whole MINTED settlement to another partner. Both wallets must be whitelisted by the DAO and KYC-verified on-chain.">
        {!options.length ? <Empty>You hold no MINTED settlement to transfer.</Empty> : (
          <div className="form">
            <Field label="Settlement"><select value={sel?.referenceId} onChange={(e) => setRef(e.target.value)}>{options.map((s) => <option key={s.referenceId} value={s.referenceId}>{s.referenceId} — {Number(s.amount).toLocaleString()}</option>)}</select></Field>
            <Field label="Destination wallet" hint="Must be an ACTIVE whitelisted partner (register it in Wallets, then the DAO approves)">
              <input list="known" value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" /><datalist id="known">{known.map((w) => <option key={w.address} value={w.address}>{w.label}</option>)}</datalist>
            </Field>
            <div><Btn variant="primary" busy={busy} disabled={!to} onClick={send}>Transfer</Btn></div>
          </div>
        )}
      </Card>
      <Card title="Transfers"><TxTable rows={xfers} empty="No transfers yet." /></Card>
    </>
  );
}

function Withdraw({ o, mine, token, me, reload }: { o: any; mine: any[]; token: string; me: string; reload: () => void }) {
  const options = mine.filter((s) => s.status === 'MINTED' || s.status === 'TRANSFERRED');
  const [ref, setRef] = useState('');
  const [bank, setBank] = useState({ holder: '', account: '', ifsc: '' });
  const [win, setWin] = useState('');
  const [busy, setBusy] = useState(false);
  const sel = options.find((s) => s.referenceId === (ref || options[0]?.referenceId));
  const request = async () => {
    if (!sel) return;
    setBusy(true);
    await run(() => api('POST', '/withdrawals', { token, idem: idem(`wd-${sel.referenceId}`), body: { amount: sel.amount, bankDetails: { holder: bank.holder, accountNumber: bank.account, ifsc: bank.ifsc }, fromAddress: me, referenceId: sel.referenceId, ...(win ? { windowMinutes: Number(win) } : {}) } }),
      'Withdrawal requested. The settlement is being locked on-chain.', reload);
    setBusy(false);
  };
  return (
    <>
      <Card title="Request a withdrawal" sub="Locks the whole settlement on-chain (ON_HOLD). Then you pay the customer, prove the payout, and the DAO votes: approved → burned, rejected or expired → released back to you.">
        {!options.length ? <Empty>You hold no settlement that can be withdrawn.</Empty> : (
          <div className="form">
            <Field label="Settlement"><select value={sel?.referenceId} onChange={(e) => setRef(e.target.value)}>{options.map((s) => <option key={s.referenceId} value={s.referenceId}>{s.referenceId} — {Number(s.amount).toLocaleString()}</option>)}</select></Field>
            <Field label="Account holder"><input value={bank.holder} onChange={(e) => setBank({ ...bank, holder: e.target.value })} /></Field>
            <Field label="Account no."><input value={bank.account} onChange={(e) => setBank({ ...bank, account: e.target.value })} /></Field>
            <Field label="IFSC"><input value={bank.ifsc} onChange={(e) => setBank({ ...bank, ifsc: e.target.value })} /></Field>
            <Field label="Verification window"><select value={win} onChange={(e) => setWin(e.target.value)}><option value="">Contract default</option><option value="2">2 min (to demo expiry)</option><option value="15">15 min</option><option value="60">60 min</option></select></Field>
            <div><Btn variant="primary" busy={busy} disabled={!bank.holder || !bank.account} onClick={request}>Request withdrawal</Btn></div>
          </div>
        )}
      </Card>
      <Card title="Withdrawals">
        {!o.withdrawals.length ? <Empty>No withdrawals yet.</Empty> : <div style={{ display: 'grid', gap: 12 }}>{o.withdrawals.map((w: any) => <WithdrawalCard key={w.id} w={w} token={token} reload={reload} />)}</div>}
      </Card>
    </>
  );
}

function WithdrawalCard({ w, token, reload }: { w: any; token: string; reload: () => void }) {
  const [utr, setUtr] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const v = w.verification;
  const idx = { LOCK_PENDING: 0, LOCKED: 1, PAYOUT_SUBMITTED: 2, SETTLED: 4, RELEASED: 4, FAILED: 0 }[w.status as string] ?? 0;
  const proof = async () => {
    setBusy('proof');
    await run(async () => {
      if (!w.Documents?.length) { if (!file) throw new Error('Attach the payout receipt first'); await uploadDoc(`/withdrawals/${w.id}/documents`, file, token); }
      await api('POST', `/withdrawals/${w.id}/payout-proof`, { token, body: { payoutReference: utr } });
    }, 'Payout proof is on-chain. The DAO can now vote.', reload);
    setBusy(null);
  };
  const extend = async () => { setBusy('ext'); await run(() => api('POST', `/withdrawals/${w.id}/extend`, { token, body: { reason: 'Bank payout still processing' } }), 'Window extended on-chain', reload); setBusy(null); };
  return (
    <div className="proposal">
      <div className="row"><b>{w.referenceId}</b><span>{Number(w.amount).toLocaleString()}</span><Badge s={w.status} /><span className="muted small">{w.bankDetails?.holder}</span></div>
      <div className="hsteps">
        {['Lock on-chain', 'Payout proof', 'DAO vote', 'Burn / release'].map((l, i) => <div key={l} className={i + 1 < idx ? 'done' : i + 1 === idx ? 'now' : ''}>{l}</div>)}
      </div>
      <Verification v={v} />
      {w.status === 'LOCKED' && (
        <div className="form">
          <Field label="Payout bank reference (UTR)"><input value={utr} onChange={(e) => setUtr(e.target.value)} placeholder="PAYOUT-123456" /></Field>
          <Field label="Payout receipt" hint="SHA-256 is written on-chain"><input type="file" accept={ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
          <div className="row"><Btn variant="primary" busy={busy === 'proof'} disabled={!utr} onClick={proof}>Submit payout proof</Btn><Btn busy={busy === 'ext'} onClick={extend}>⏱ Extend window</Btn></div>
        </div>
      )}
      {w.status === 'PAYOUT_SUBMITTED' && <div className="row"><span className="muted">Payout proof is on-chain · awaiting DAO votes</span><Btn busy={busy === 'ext'} onClick={extend}>⏱ Extend window</Btn></div>}
      {w.status === 'LOCK_PENDING' && <span className="muted">Locking the settlement on-chain…</span>}
      {w.message && <div className="muted small">{w.message}</div>}
      <div className="small">{v?.lockTxHash && <>lock <TxLink hash={v.lockTxHash} /> </>}{v?.proofTxHash && <>· proof <TxLink hash={v.proofTxHash} /> </>}{v?.executeTxHash && <>· burn <TxLink hash={v.executeTxHash} /> </>}{v?.releaseTxHash && <>· release <TxLink hash={v.releaseTxHash} /></>}</div>
    </div>
  );
}

function Wallets({ o, token, reload }: { o: any; token: string; reload: () => void }) {
  const [addr, setAddr] = useState('');
  const [label, setLabel] = useState('');
  const add = () => run(() => api('POST', '/wallets', { token, body: { address: addr, label } }), 'Wallet submitted for DAO whitelisting', () => { setAddr(''); setLabel(''); reload(); });
  return (
    <>
      <Card title="Your wallets">
        <div className="tbl-wrap"><table><thead><tr><th>Label</th><th>Address</th><th>Whitelist status</th><th>Note</th></tr></thead>
          <tbody>{o.wallets.map((w: any) => <tr key={w.walletId}><td>{w.label}</td><td><AddrLink a={w.address} /></td><td><Badge s={w.status} /></td><td className="muted small">{w.reason || (w.status === 'PENDING' ? 'Waiting for a DAO member' : '')}</td></tr>)}</tbody></table></div>
      </Card>
      <Card title="Register another wallet" sub="For example a counterparty you want to transfer to. A DAO member must whitelist it before it can receive anything.">
        <div className="form">
          <Field label="Wallet address"><input value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x…" /></Field>
          <Field label="Label"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Partner payouts" /></Field>
          <div><Btn variant="primary" disabled={!addr || !label} onClick={add}>Submit for whitelisting</Btn></div>
        </div>
      </Card>
    </>
  );
}

function TxTable({ rows, empty }: { rows: any[]; empty: string }) {
  if (!rows.length) return <Empty>{empty}</Empty>;
  return (
    <div className="tbl-wrap"><table><thead><tr><th>When</th><th>Type</th><th>Reference</th><th>Amount</th><th>Status</th><th>Transaction</th></tr></thead>
      <tbody>{rows.map((t) => (
        <tr key={t.id}><td className="small">{new Date(t.createdAt).toLocaleTimeString()}</td><td>{t.type}</td><td>{t.referenceId}</td><td>{Number(t.amount).toLocaleString()}</td>
          <td><Badge s={t.status} />{t.failureReason && <div className="muted small">{t.failureReason}</div>}</td><td><TxLink hash={t.blockchainTxHash} /></td></tr>
      ))}</tbody></table></div>
  );
}

function Activity({ o }: { o: any }) {
  return <Card title="All on-chain activity"><TxTable rows={o.transactions} empty="Nothing yet." /></Card>;
}
