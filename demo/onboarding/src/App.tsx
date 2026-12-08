import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Wallet } from 'ethers';
import { ApiError, call, clearLog, friendly, getBase, getLog, healthUrl, setBase, short, subscribe, uid } from './api';

/* ---------- persisted onboarding state ---------- */
interface State { name: string; address: string; key: string; clientId: string; depositRef: string; depositId: string; mintId: string; bank: string; amount: string; secret?: string }
const EMPTY: State = { name: '', address: '', key: '', clientId: '', depositRef: '', depositId: '', mintId: '', bank: '', amount: '1000.00' };
const load = (): State => { try { return { ...EMPTY, ...JSON.parse(localStorage.getItem('ob_state') || '{}') }; } catch { return EMPTY; } };

const STEPS = [
  { id: 0, title: 'Connect', hint: 'Check the API is reachable' },
  { id: 1, title: 'Create account', hint: 'Get your API key' },
  { id: 2, title: 'Verify & approve', hint: 'Test key, wait for wallet whitelist' },
  { id: 3, title: 'Deposit', hint: 'Record fiat + upload proof' },
  { id: 4, title: 'Mint', hint: 'Turn the deposit into settlement value' },
  { id: 5, title: 'Move money', hint: 'Transfer or withdraw' },
];

/* ---------- small UI helpers ---------- */
const copy = (t: string) => navigator.clipboard?.writeText(t);
function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return <button className="btn sm" onClick={() => { copy(text); setOk(true); setTimeout(() => setOk(false), 1200); }}>{ok ? '✓ Copied' : label}</button>;
}
function Alert({ kind, children }: { kind: 'ok' | 'warn' | 'bad' | 'info'; children: React.ReactNode }) { return <div className={`alert ${kind}`}>{children}</div>; }
function Field({ label, help, children }: { label: string; help?: string; children: React.ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{help && <small>{help}</small>}</label>;
}
function Code({ title, curl }: { title?: string; curl: string }) {
  return (
    <details className="code">
      <summary>{title || 'See the equivalent request'}</summary>
      <pre>{curl}</pre><Copy text={curl} />
    </details>
  );
}
function useAction() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await fn(); } catch (e: any) { setErr(friendly(e)); } finally { setBusy(false); }
  };
  return { busy, err, run, setErr };
}

/* ---------- API log ---------- */
function ApiLog() {
  const entries = useSyncExternalStore(subscribe, getLog);
  const [open, setOpen] = useState(false);
  return (
    <aside className={`log ${open ? 'open' : ''}`}>
      <button className="log-h" onClick={() => setOpen(!open)}>
        <b>Live API calls</b><span className="pill">{entries.length}</span><span>{open ? '▾' : '▴'}</span>
      </button>
      {open && (
        <div className="log-b">
          <div className="row"><span className="muted small">Every request this page makes — copy it into your own code.</span><button className="btn sm" onClick={clearLog}>Clear</button></div>
          {entries.length === 0 && <p className="muted">Nothing yet.</p>}
          {entries.map((e) => (
            <details key={e.id}>
              <summary><span className={`st ${typeof e.status === 'number' && e.status < 400 ? 'g' : 'r'}`}>{e.status}</span> <b>{e.method}</b> {e.path} <span className="muted">{e.ms}ms</span></summary>
              <pre>{JSON.stringify({ request: e.request, response: e.response }, null, 2)}</pre>
            </details>
          ))}
        </div>
      )}
    </aside>
  );
}

/* ---------- Step 0: connect ---------- */
function StepConnect({ done }: { done: () => void }) {
  const [url, setUrl] = useState(getBase());
  const [status, setStatus] = useState<'idle' | 'ok' | 'bad' | 'wait'>('idle');
  const check = useCallback(async () => {
    setStatus('wait'); setBase(url);
    try { const r = await fetch(healthUrl()); setStatus(r.ok ? 'ok' : 'bad'); } catch { setStatus('bad'); }
  }, [url]);
  useEffect(() => { check(); /* eslint-disable-next-line */ }, []);
  return (
    <section className="card">
      <h2>Welcome 👋 Let's get you live in about 5 minutes</h2>
      <p className="muted">You'll create an account, get an API key, record a deposit and mint settlement value — with every API call shown so you can copy it into your own system.</p>
      <Field label="Settlement API base URL"><input value={url} onChange={(e) => setUrl(e.target.value)} /></Field>
      <div className="row"><button className="btn" onClick={check}>{status === 'wait' ? 'Checking…' : 'Test connection'}</button>
        {status === 'ok' && <span className="good">● API is reachable</span>}
        {status === 'bad' && <span className="badc">● Can't reach the API</span>}</div>
      {status === 'bad' && <Alert kind="bad">Start the backend (<code>npm run dev</code> in Settlement-Layer) and make sure the URL above matches its port, then test again.</Alert>}
      <div className="actions"><button className="btn primary" disabled={status !== 'ok'} onClick={done}>Continue →</button></div>
    </section>
  );
}

/* ---------- Step 1: create account ---------- */
function StepAccount({ s, set, done }: { s: State; set: (p: Partial<State>) => void; done: () => void }) {
  const [name, setName] = useState(s.name);
  const [address, setAddress] = useState(s.address);
  const [secret, setSecret] = useState<string | undefined>(s.secret);
  const a = useAction();
  const valid = /^0x[0-9a-fA-F]{40}$/.test(address);
  const gen = () => { const w = Wallet.createRandom(); setAddress(w.address); setSecret(w.privateKey); };
  const metamask = async () => {
    try { const [acc] = await (window as any).ethereum.request({ method: 'eth_requestAccounts' }); setAddress(acc); setSecret(undefined); }
    catch { a.setErr('MetaMask connection was cancelled.'); }
  };
  const body = { name, permissions: ['MINT', 'TRANSFER', 'WITHDRAW', 'WITHDRAW_STATUS', 'TRANSACTION_READ', 'DEPOSIT_WRITE'], blockchainAddress: address };
  const submit = () => a.run(async () => {
    const r = await call('POST', '/clients/register', { body });
    set({ name, address, secret, key: r.apiKey, clientId: r.clientId });
  });
  if (s.key) {
    return (
      <section className="card">
        <h2>✅ Account created</h2>
        <Alert kind="warn"><b>Save your API key now.</b> The server shows it only once. We've kept a copy in this browser for the demo.</Alert>
        <div className="keybox"><code>{s.key}</code><Copy text={s.key} /><button className="btn sm" onClick={() => {
          const b = new Blob([`CLIENT_ID=${s.clientId}\nAPI_KEY=${s.key}\nWALLET=${s.address}\n`]);
          const l = document.createElement('a'); l.href = URL.createObjectURL(b); l.download = 'vittagems.env'; l.click();
        }}>Download .env</button></div>
        <dl className="kv"><dt>Client ID</dt><dd className="mono">{s.clientId}</dd><dt>Settlement wallet</dt><dd className="mono">{s.address}</dd></dl>
        {s.secret && <details><summary>Demo wallet private key (testnet only)</summary><div className="keybox"><code>{s.secret}</code><Copy text={s.secret} /></div></details>}
        <div className="actions"><button className="btn primary" onClick={done}>Continue →</button></div>
      </section>
    );
  }
  return (
    <section className="card">
      <h2>Create your account</h2>
      <p className="muted">One call creates your client, issues an API key and submits your settlement wallet for whitelisting.</p>
      <Field label="Company name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme Payments" /></Field>
      <Field label="Settlement wallet address" help="The wallet that will receive and hold settlement value.">
        <input value={address} onChange={(e) => setAddress(e.target.value.trim())} placeholder="0x…" className="mono" />
      </Field>
      <div className="row">
        <button className="btn" onClick={gen}>Generate a test wallet</button>
        {(window as any).ethereum && <button className="btn" onClick={metamask}>Use MetaMask</button>}
        {address && !valid && <span className="badc small">Not a valid address</span>}
      </div>
      <Code curl={`curl -X POST ${getBase()}/clients/register \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(body)}'`} />
      {a.err && <Alert kind="bad">{a.err}</Alert>}
      <div className="actions"><button className="btn primary" disabled={!name.trim() || !valid || a.busy} onClick={submit}>{a.busy ? 'Creating…' : 'Create account & get API key'}</button></div>
    </section>
  );
}

/* ---------- Step 2: verify + approval ---------- */
function StepVerify({ s, done }: { s: State; done: () => void }) {
  const [ov, setOv] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const a = useAction();
  const load = useCallback(async () => {
    try { setOv(await call('GET', '/client/overview', { key: s.key, quiet: true })); setErr(null); } catch (e: any) { setErr(friendly(e)); }
  }, [s.key]);
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, [load]);
  const wallet = (ov?.wallets || []).find((w: any) => w.address?.toLowerCase() === s.address.toLowerCase());
  const status: string = wallet?.status || 'PENDING';
  const test = () => a.run(async () => { await call('GET', '/client', { key: s.key }); });
  return (
    <section className="card">
      <h2>Verify your key & wait for wallet approval</h2>
      <p className="muted">Every authenticated call sends <code>Authorization: Bearer &lt;API key&gt;</code>. Try it:</p>
      <div className="row"><button className="btn" onClick={test} disabled={a.busy}>Call GET /client</button>{!a.err && !a.busy && getLog().some((l) => l.path === '/client' && l.status === 200) && <span className="good">● Key works</span>}</div>
      <Code curl={`curl ${getBase()}/client \\\n  -H 'Authorization: Bearer ${s.key}'`} />
      {a.err && <Alert kind="bad">{a.err}</Alert>}
      <hr />
      <h3>Wallet whitelist status</h3>
      <div className="row"><span className={`badge ${status}`}>{status}</span><span className="mono">{short(s.address)}</span></div>
      {status === 'PENDING' && <Alert kind="info">A DAO member must approve your wallet before you can mint. This page checks every few seconds. <i>Demo tip: open the DAO portal (<code>demo/portal</code>) → Wallets → Approve.</i></Alert>}
      {status === 'ACTIVE' && <Alert kind="ok">Your wallet is approved. You're ready to deposit.</Alert>}
      {(status === 'REJECTED' || status === 'REVOKED') && <Alert kind="bad">Wallet {status.toLowerCase()}{wallet?.reason ? `: ${wallet.reason}` : ''}. Contact support or register another wallet.</Alert>}
      {err && <Alert kind="bad">{err}</Alert>}
      <div className="actions"><button className="btn primary" onClick={done}>{status === 'ACTIVE' ? 'Continue →' : 'Continue anyway →'}</button></div>
    </section>
  );
}

/* ---------- Step 3: deposit ---------- */
function StepDeposit({ s, set, done }: { s: State; set: (p: Partial<State>) => void; done: () => void }) {
  const [amount, setAmount] = useState(s.amount);
  const [ref, setRef] = useState(s.depositRef || uid('DEP'));
  const [bank, setBank] = useState(s.bank || uid('UTR'));
  const [file, setFile] = useState<File | null>(null);
  const [uploaded, setUploaded] = useState(false);
  const a = useAction(); const u = useAction();
  const record = () => a.run(async () => {
    const r = await call('POST', '/deposits', { key: s.key, body: { amount, currency: 'USD', referenceId: ref, bankReference: bank } });
    set({ depositRef: ref, depositId: r.depositId, bank, amount });
  });
  const upload = () => u.run(async () => {
    if (!file) throw new ApiError('Choose a file first', 400, 'NOFILE');
    if (file.size > 10 * 1024 * 1024) throw new ApiError('File is larger than 10 MB', 413, 'BIG');
    await call('POST', `/deposits/${s.depositId}/documents`, { key: s.key, file });
    setUploaded(true);
  });
  return (
    <section className="card">
      <h2>Record a deposit</h2>
      <p className="muted">Tell us about the fiat payment you sent to the bank, then attach proof. Its SHA-256 hash is anchored on-chain.</p>
      {!s.depositId ? (<>
        <div className="grid">
          <Field label="Amount (USD)"><input value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          <Field label="Reference ID" help="Your unique key for this settlement."><input value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
          <Field label="Bank reference (UTR)"><input value={bank} onChange={(e) => setBank(e.target.value)} /></Field>
        </div>
        <Code curl={`curl -X POST ${getBase()}/deposits \\\n  -H 'Authorization: Bearer ${s.key}' -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify({ amount, currency: 'USD', referenceId: ref, bankReference: bank })}'`} />
        {a.err && <Alert kind="bad">{a.err}</Alert>}
        <div className="actions"><button className="btn primary" disabled={a.busy || !/^\d+(\.\d{1,2})?$/.test(amount)} onClick={record}>{a.busy ? 'Recording…' : 'Record deposit'}</button></div>
      </>) : (<>
        <Alert kind="ok">Deposit <b>{s.depositRef}</b> recorded (PENDING_VERIFICATION).</Alert>
        <h3>Attach proof of payment</h3>
        <input type="file" accept=".png,.jpg,.jpeg,.pdf,.txt,.csv,.doc,.docx,.xls,.xlsx" onChange={(e) => { setFile(e.target.files?.[0] || null); setUploaded(false); }} />
        <p className="muted small">No bank slip handy? Any small PDF or image works for the demo. Max 10 MB.</p>
        <Code curl={`curl -X POST ${getBase()}/deposits/${s.depositId}/documents \\\n  -H 'Authorization: Bearer ${s.key}' \\\n  -H 'Content-Type: application/pdf' -H 'X-File-Name: proof.pdf' \\\n  --data-binary @proof.pdf`} />
        {u.err && <Alert kind="bad">{u.err}</Alert>}
        {uploaded && <Alert kind="ok">Proof uploaded.</Alert>}
        <div className="actions">
          <button className="btn" disabled={!file || u.busy} onClick={upload}>{u.busy ? 'Uploading…' : 'Upload proof'}</button>
          <button className="btn primary" disabled={!uploaded} onClick={done}>Continue →</button>
        </div>
      </>)}
    </section>
  );
}

/* ---------- Step 4: mint ---------- */
function StepMint({ s, set, done }: { s: State; set: (p: Partial<State>) => void; done: () => void }) {
  const a = useAction();
  const [tx, setTx] = useState<any>(null);
  const idem = useRef(uid('IDEM'));
  const body = { amount: s.amount, referenceId: s.depositRef, toAddress: s.address };
  const submit = () => a.run(async () => {
    const r = await call('POST', '/mint', { key: s.key, idem: idem.current, body });
    set({ mintId: r.transactionId || r.id || r.mintId || '' });
    setTx(r);
  });
  useEffect(() => {
    if (!s.mintId) return;
    const f = async () => { try { setTx(await call('GET', `/mint/${s.mintId}`, { key: s.key, quiet: true })); } catch { /* keep last */ } };
    f(); const t = setInterval(f, 4000); return () => clearInterval(t);
  }, [s.mintId, s.key]);
  const st: string = tx?.status || '';
  const finished = ['COMPLETED', 'CONFIRMED', 'SUCCESS', 'MINTED'].includes(st.toUpperCase());
  return (
    <section className="card">
      <h2>Mint settlement value</h2>
      <p className="muted">This submits your deposit for DAO verification. Once approved, value is minted to your wallet on-chain. The <code>Idempotency-Key</code> header makes retries safe.</p>
      <dl className="kv"><dt>Deposit</dt><dd className="mono">{s.depositRef}</dd><dt>Amount</dt><dd>{s.amount} USD</dd><dt>To</dt><dd className="mono">{short(s.address)}</dd></dl>
      <Code curl={`curl -X POST ${getBase()}/mint \\\n  -H 'Authorization: Bearer ${s.key}' \\\n  -H 'Idempotency-Key: ${idem.current}' -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(body)}'`} />
      {a.err && <Alert kind="bad">{a.err}</Alert>}
      {tx && <Alert kind={finished ? 'ok' : 'info'}>Status: <b>{st || 'QUEUED'}</b>{tx.txHash && <> · <span className="mono">{short(tx.txHash)}</span></>}{!finished && ' — waiting for DAO approval & on-chain confirmation. Updates automatically.'}</Alert>}
      <div className="actions">
        <button className="btn primary" disabled={a.busy || !!s.mintId} onClick={submit}>{a.busy ? 'Submitting…' : s.mintId ? 'Submitted' : 'Mint'}</button>
        <button className="btn" disabled={!s.mintId} onClick={done}>{finished ? 'Continue →' : 'Skip ahead →'}</button>
      </div>
    </section>
  );
}

/* ---------- Withdrawal tracker: lock -> payout UTR -> DAO vote -> settled ---------- */
function WithdrawalTracker({ s, id }: { s: State; id: string }) {
  const [w, setW] = useState<any>(null);
  const [utr, setUtr] = useState(uid('UTR'));
  const [notes, setNotes] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [proofUp, setProofUp] = useState(false);
  const [sent, setSent] = useState(false);
  const [why, setWhy] = useState('Bank batch payout is delayed');
  const up = useAction(); const sub = useAction(); const ext = useAction();
  const load = useCallback(async () => { try { setW(await call('GET', `/withdrawals/${id}`, { key: s.key, quiet: true })); } catch { /* keep last */ } }, [id, s.key]);
  useEffect(() => { load(); const t = setInterval(load, 4000); return () => clearInterval(t); }, [load]);
  const st: string = (w?.status || 'REQUESTED').toUpperCase();
  const locked = st === 'LOCKED';
  const final = ['SETTLED', 'COMPLETED', 'RELEASED', 'REJECTED', 'EXPIRED', 'FAILED'].includes(st);
  const stages = ['REQUESTED', 'LOCKED', 'PAYOUT SUBMITTED', 'DAO VERDICT'];
  const at = final ? 3 : sent ? 2 : locked ? 1 : 0;
  return (
    <div className="track">
      <h3>Withdrawal {short(id)}</h3>
      <ol className="mini">{stages.map((x, i) => <li key={x} className={i < at ? 'done' : i === at ? 'cur' : ''}>{x}</li>)}</ol>
      <p className="muted small">Current status: <b>{st}</b>. Updates automatically.</p>
      {!locked && !final && !sent && <Alert kind="info">Funds are being locked on-chain. Once the status is <b>LOCKED</b>, you'll be asked to pay your customer and submit the bank reference (UTR).</Alert>}
      {locked && !sent && (<>
        <Alert kind="warn"><b>Your action:</b> funds are locked. 1) Pay your customer from <i>your</i> bank. 2) Submit that transfer's UTR here. The DAO then verifies it. If you do nothing, the window expires and the funds are released back to you.</Alert>
        <Field label="Payout bank reference (UTR)"><input value={utr} onChange={(e) => setUtr(e.target.value)} /></Field>
        <Field label="Notes (optional)"><input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="IMPS to customer" /></Field>
        <Field label="Payout proof (bank slip / screenshot)" help="Optional but recommended — its hash is recorded on-chain for the DAO.">
          <input type="file" accept=".png,.jpg,.jpeg,.pdf" onChange={(e) => { setFile(e.target.files?.[0] || null); setProofUp(false); }} />
        </Field>
        {file && !proofUp && <button className="btn sm" disabled={up.busy} onClick={() => up.run(async () => { await call('POST', `/withdrawals/${id}/documents`, { key: s.key, file }); setProofUp(true); })}>{up.busy ? 'Uploading…' : 'Upload proof first'}</button>}
        {proofUp && <span className="good small">● Proof uploaded</span>}
        {up.err && <Alert kind="bad">{up.err}</Alert>}
        <Code curl={`curl -X POST ${getBase()}/withdrawals/${id}/payout-proof \\\n  -H 'Authorization: Bearer ${s.key}' -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify({ payoutReference: utr, notes })}'`} />
        {sub.err && <Alert kind="bad">{sub.err}</Alert>}
        <div className="actions">
          <button className="btn primary" disabled={sub.busy || !utr.trim() || (!!file && !proofUp)} onClick={() => sub.run(async () => { await call('POST', `/withdrawals/${id}/payout-proof`, { key: s.key, body: { payoutReference: utr, notes } }); setSent(true); })}>{sub.busy ? 'Submitting…' : 'Submit UTR for DAO verification'}</button>
        </div>
      </>)}
      {sent && !final && <Alert kind="info">UTR submitted. Waiting for DAO members to verify and vote (DAO portal → Verification queue). Bank slow? Extend the window below.</Alert>}
      {(locked || sent) && !final && (
        <details className="code"><summary>Bank delayed? Extend the payout window</summary>
          <Field label="Reason"><input value={why} onChange={(e) => setWhy(e.target.value)} /></Field>
          {ext.err && <Alert kind="bad">{ext.err}</Alert>}
          <button className="btn sm" disabled={ext.busy || !why.trim()} onClick={() => ext.run(async () => { await call('POST', `/withdrawals/${id}/extend`, { key: s.key, body: { reason: why } }); await load(); })}>Extend window</button>
        </details>)}
      {final && <Alert kind={['SETTLED', 'COMPLETED'].includes(st) ? 'ok' : 'bad'}>{['SETTLED', 'COMPLETED'].includes(st) ? '🎉 Withdrawal complete — the DAO approved and the locked funds were burned.' : `Withdrawal ended as ${st}. Locked funds are released back to your wallet.`}{w?.blockchainTxHash && <> Tx <span className="mono">{short(w.blockchainTxHash)}</span></>}</Alert>}
    </div>
  );
}

/* ---------- Step 5: move money ---------- */
function StepMove({ s }: { s: State }) {
  const [tab, setTab] = useState<'transfer' | 'withdraw'>('transfer');
  const [to, setTo] = useState('');
  const [amt, setAmt] = useState('100.00');
  const [acct, setAcct] = useState('000123456789');
  const [ifsc, setIfsc] = useState('HDFC0001234');
  const [res, setRes] = useState<any>(null);
  const [wid, setWid] = useState(localStorage.getItem('ob_wid') || '');
  const a = useAction();
  const go = () => a.run(async () => {
    setRes(null);
    if (tab === 'transfer') setRes(await call('POST', '/transfers', { key: s.key, idem: uid('IDEM'), body: { amount: amt, fromAddress: s.address, toAddress: to, referenceId: s.depositRef } }));
    else {
      const r = await call('POST', '/withdrawals', { key: s.key, idem: uid('IDEM'), body: { amount: amt, fromAddress: s.address, referenceId: s.depositRef, bankDetails: { accountNumber: acct, ifsc, name: s.name } } });
      setRes(r); setWid(r.withdrawalId); localStorage.setItem('ob_wid', r.withdrawalId);
    }
  });
  return (
    <section className="card">
      <h2>🎉 You're live — now move money</h2>
      <p className="muted">Transfer to another approved partner, or redeem to fiat. Both need your settlement to be minted.</p>
      <div className="tabs"><button className={tab === 'transfer' ? 'on' : ''} onClick={() => setTab('transfer')}>Transfer</button><button className={tab === 'withdraw' ? 'on' : ''} onClick={() => setTab('withdraw')}>Withdraw</button></div>
      <div className="grid">
        <Field label="Amount"><input value={amt} onChange={(e) => setAmt(e.target.value)} /></Field>
        {tab === 'transfer'
          ? <Field label="Recipient wallet (approved partner)"><input className="mono" value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="0x…" /></Field>
          : <><Field label="Bank account number"><input value={acct} onChange={(e) => setAcct(e.target.value)} /></Field><Field label="IFSC / routing"><input value={ifsc} onChange={(e) => setIfsc(e.target.value)} /></Field></>}
      </div>
      {a.err && <Alert kind="bad">{a.err}</Alert>}
      {res && <Alert kind="ok">Accepted (202). Track it with <code>GET /{tab === 'transfer' ? 'transfers' : 'withdrawals'}/{res.transactionId || res.withdrawalId || res.id}</code>.</Alert>}
      <div className="actions"><button className="btn primary" disabled={a.busy || (tab === 'transfer' && !/^0x[0-9a-fA-F]{40}$/.test(to))} onClick={go}>{a.busy ? 'Sending…' : tab === 'transfer' ? 'Send transfer' : 'Request withdrawal'}</button></div>
      {wid && <><hr /><WithdrawalTracker s={s} id={wid} /></>}
      <hr />
      <h3>Next steps</h3>
      <ul className="muted"><li>Full reference: <a href={new URL(getBase()).origin + '/api-docs'} target="_blank" rel="noreferrer">Swagger API docs</a></li><li>Open the "Live API calls" drawer to copy any request above.</li></ul>
    </section>
  );
}

/* ---------- shell ---------- */
export default function App() {
  const [s, setS] = useState<State>(load);
  const [step, setStep] = useState<number>(() => Number(localStorage.getItem('ob_step') || 0));
  const set = (p: Partial<State>) => setS((o) => { const n = { ...o, ...p }; localStorage.setItem('ob_state', JSON.stringify(n)); return n; });
  const go = (n: number) => { setStep(n); localStorage.setItem('ob_step', String(n)); window.scrollTo(0, 0); };
  const reach = (i: number) => i <= 1 || (i <= 3 && !!s.key) || !!s.depositId;
  const reset = () => { if (confirm('Start over? This clears the saved API key from this browser.')) { localStorage.removeItem('ob_state'); localStorage.removeItem('ob_step'); localStorage.removeItem('ob_wid'); setS(EMPTY); setStep(0); } };
  return (
    <>
      <header className="top"><div className="brand">Vitta<span>Gems</span> <small>Client onboarding</small></div>
        <div className="grow" />{s.key && <span className="muted small">Signed up as <b>{s.name}</b></span>}<button className="btn sm" onClick={reset}>Start over</button></header>
      <main className="wrap">
        <ol className="stepper">
          {STEPS.map((t) => (
            <li key={t.id} className={`${step === t.id ? 'cur' : ''} ${step > t.id ? 'done' : ''}`}>
              <button disabled={!reach(t.id)} onClick={() => go(t.id)}><i>{step > t.id ? '✓' : t.id + 1}</i><b>{t.title}</b><small>{t.hint}</small></button>
            </li>
          ))}
        </ol>
        {step === 0 && <StepConnect done={() => go(1)} />}
        {step === 1 && <StepAccount s={s} set={set} done={() => go(2)} />}
        {step === 2 && <StepVerify s={s} done={() => go(3)} />}
        {step === 3 && <StepDeposit s={s} set={set} done={() => go(4)} />}
        {step === 4 && <StepMint s={s} set={set} done={() => go(5)} />}
        {step === 5 && <StepMove s={s} />}
      </main>
      <ApiLog />
    </>
  );
}
