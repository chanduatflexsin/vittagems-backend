import { useEffect, useState } from 'react';
import { BrowserProvider, Contract } from 'ethers';
import { api, fetchDocUrl } from '../lib/api';
import { countdown, usePoll, useTick } from '../lib/hooks';
import { useSession } from '../lib/session';
import { WalletState, SETTLEMENT_ABI, contractAt, ensureChain, sameAddr, sha256File, short, walletError } from '../lib/wallet';
import { WalletLogin } from '../components/WalletLogin';
import { AddrLink, Badge, Btn, Card, Empty, Field, Mono, Notice, Tabs, TxLink, VoteBar } from '../components/ui';
import { toast } from '../lib/toast';

interface Cfg { quorum: number; activeMembers: number; settlementAddress: string; chainId: number }

export function Dao({ wallet }: { wallet: WalletState }) {
  const { session, set, clear } = useSession('DAO');
  const cfg = usePoll(() => api<Cfg>('GET', '/dao/config', { quiet: true }), 10000);
  const [onChain, setOnChain] = useState<boolean | null>(null);

  // Direct on-chain check of the connected wallet, before any sign-in.
  useEffect(() => {
    setOnChain(null);
    const c = cfg.data;
    if (!wallet.address || !c || wallet.chainId !== c.chainId || session) return;
    (async () => {
      try {
        const p = new BrowserProvider(window.ethereum);
        const k = new Contract(c.settlementAddress, SETTLEMENT_ABI, p);
        setOnChain(await k.hasRole(await k.DAO_MEMBER(), wallet.address));
      } catch { setOnChain(null); }
    })();
  }, [wallet.address, wallet.chainId, cfg.data?.settlementAddress, session]);

  if (!session) {
    const wrongChain = cfg.data && wallet.chainId && wallet.chainId !== cfg.data.chainId;
    return (
      <>
        <div className="page-h"><div><h1>DAO member portal</h1><p className="muted">Step 3 · Sign in with your DAO member wallet. The wallet must be registered by an admin and hold DAO_MEMBER on-chain.</p></div></div>
        <Card>
          <WalletLogin role="DAO" wallet={wallet} onLogin={set}>
            {wrongChain && <Notice kind="warn">MetaMask is on chain {wallet.chainId}; this deployment uses chain {cfg.data!.chainId}. <Btn className="sm" onClick={() => ensureChain(cfg.data!.chainId)}>Switch network</Btn></Notice>}
            {onChain !== null && <Notice kind={onChain ? 'good' : 'bad'}>On-chain check: this wallet {onChain ? <b>holds DAO_MEMBER</b> : <b>does NOT hold DAO_MEMBER</b>} on the settlement contract{onChain ? '.' : '. Ask the admin to add it.'}</Notice>}
          </WalletLogin>
        </Card>
      </>
    );
  }
  return (
    <>
      <div className="page-h">
        <div><h1>DAO member portal</h1><p className="muted">{session.profile.name} · <span className="mono">{short(session.address, 8, 6)}</span> · quorum {cfg.data?.quorum ?? '?'}</p></div>
        <Btn onClick={clear}>Sign out</Btn>
      </div>
      {wallet.address && !sameAddr(wallet.address, session.address) && <Notice kind="warn">MetaMask is on a different account than your DAO session. Votes are sent from the <b>currently selected</b> account and the API only accepts your own wallet's vote. Switch back to {short(session.address)}.</Notice>}
      <Console token={session.token} cfg={cfg.data} wallet={wallet} onExpired={clear} />
    </>
  );
}

function Console({ token, cfg, wallet, onExpired }: { token: string; cfg: Cfg | null; wallet: WalletState; onExpired: () => void }) {
  const [tab, setTab] = useState<'proposals' | 'wallets' | 'history'>('proposals');
  const guard = (e: any) => { if (e.status === 401) onExpired(); throw e; };
  const props = usePoll<any>(() => api('GET', '/dao/proposals', { token, quiet: true }).catch(guard), 7000, [token]);
  const wallets = usePoll<any>(() => api('GET', '/dao/wallets', { token, quiet: true }).catch(guard), 7000, [token]);
  useTick(1000);
  const items: any[] = props.data?.items ?? [];
  const open = items.filter((p) => p.state === 'PENDING');
  const done = items.filter((p) => p.state !== 'PENDING');
  return (
    <>
      <Tabs value={tab} onChange={setTab} tabs={[
        { id: 'proposals', label: 'Deposit & withdrawal votes', badge: props.data?.needsMyVote },
        { id: 'wallets', label: 'Wallet whitelist', badge: wallets.data?.pending },
        { id: 'history', label: 'History' },
      ]} />
      {(props.error || wallets.error) && <Notice kind="bad">{props.error || wallets.error}</Notice>}
      {tab === 'proposals' && (!open.length ? <Empty>Nothing to review right now. Proposals appear when a client submits a deposit or a withdrawal payout proof.</Empty> : (
        <div style={{ display: 'grid', gap: 14 }}>{open.map((p) => <Proposal key={p.proposalId} p={p} token={token} cfg={cfg} wallet={wallet} reload={props.reload} />)}</div>
      ))}
      {tab === 'wallets' && <WalletQueue items={wallets.data?.items ?? []} token={token} reload={wallets.reload} />}
      {tab === 'history' && (!done.length ? <Empty>No resolved proposals yet.</Empty> : (
        <Card><div className="tbl-wrap"><table><thead><tr><th>Type</th><th>Reference</th><th>Client</th><th>Amount</th><th>Outcome</th><th>Transaction</th></tr></thead>
          <tbody>{done.map((p) => (
            <tr key={p.proposalId}><td>{p.type}</td><td><b>{p.referenceId}</b></td><td>{p.client?.name}</td><td>{Number(p.amount).toLocaleString()}</td>
              <td><Badge s={p.state} /><div className="muted small">{p.outcome.resolutionMessage}</div></td><td><TxLink hash={p.outcome.executeTxHash || p.outcome.releaseTxHash} /></td></tr>))}</tbody></table></div></Card>
      ))}
    </>
  );
}

function Proposal({ p, token, cfg, wallet, reload }: { p: any; token: string; cfg: Cfg | null; wallet: WalletState; reload: () => void }) {
  const [comment, setComment] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [sentTx, setSentTx] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const isDep = p.type === 'DEPOSIT';
  const ev = p.evidence;

  const record = async (hash: string) => {
    setStep('Recording your vote with the API and syncing the chain outcome…');
    await api('POST', `/dao/proposals/${p.proposalId}/votes/confirm`, { token, body: { txHash: hash } });
    setSentTx(null); setComment(''); reload();
  };

  const vote = async (approve: boolean) => {
    if (!approve && !comment.trim()) return toast('A comment is required to reject.', 'bad');
    if (!cfg) return toast('Contract info not loaded yet.', 'bad');
    try {
      await ensureChain(cfg.chainId);
      const c = contractAt(cfg.settlementAddress, SETTLEMENT_ABI, await wallet.signer());
      setStep('Confirm the vote transaction in MetaMask…');
      const tx = await (isDep ? c.voteOnDeposit : c.voteOnWithdrawal)(p.referenceId, approve, comment.trim());
      setSentTx(tx.hash);
      setStep('Vote sent. Waiting for the block…');
      await tx.wait();
      await record(tx.hash);
      toast(approve ? 'Approval recorded' : 'Rejection recorded', 'good');
    } catch (e: any) { toast(e?.status ? e.message : walletError(e), 'bad'); } finally { setStep(null); }
  };

  const retry = async () => { try { await record(sentTx!); toast('Vote recorded', 'good'); } catch (e: any) { toast(e.message, 'bad'); } finally { setStep(null); } };

  const extend = async () => {
    if (!comment.trim()) return toast('Enter a reason in the comment box.', 'bad');
    try { await api('POST', `/dao/proposals/${p.proposalId}/extend`, { token, body: { reason: comment.trim() } }); toast('Window extended on-chain', 'good'); setComment(''); reload(); }
    catch (e: any) { toast(e.message, 'bad'); }
  };

  const view = async (id: string) => { try { window.open(await fetchDocUrl(`/dao/documents/${id}`, token), '_blank'); } catch (e: any) { toast(e.message, 'bad'); } };

  return (
    <div className="proposal">
      <div className="row">
        <Badge s={p.type} label={isDep ? 'DEPOSIT → MINT' : 'WITHDRAWAL → BURN'} /><b style={{ fontSize: 17 }}>{Number(p.amount).toLocaleString()} {p.currency || ''}</b>
        <span className="mono">{p.referenceId}</span><span className="muted">from {p.client?.name}</span><span style={{ marginLeft: 'auto' }}><Badge s={p.state} /></span>
      </div>
      <dl className="kv">
        <dt>Partner wallet</dt><dd><AddrLink a={p.providerAddress} /></dd>
        {isDep ? (<><dt>Bank reference (UTR)</dt><dd className="mono">{ev.bankReference}</dd><dt>Proof hash (on-chain)</dt><dd><Mono v={ev.proofHash} n={12} /></dd></>)
          : (<><dt>Payout reference</dt><dd className="mono">{ev.payoutReference || <span className="muted">not submitted yet</span>}</dd><dt>Payout proof hash</dt><dd><Mono v={ev.payoutProofHash} n={12} /></dd><dt>Bank details</dt><dd className="small">{p.withdrawal?.bankDetails ? `${p.withdrawal.bankDetails.holder} · ${p.withdrawal.bankDetails.accountNumber} · ${p.withdrawal.bankDetails.ifsc}` : '—'}</dd></>)}
        <dt>Evidence files</dt>
        <dd>{p.documents.length ? p.documents.map((d: any) => <div key={d.documentId}>📎 {d.filename} <span className="muted small">(sha256 {d.sha256.slice(0, 10)}…)</span> <Btn className="sm" onClick={() => view(d.documentId)}>View</Btn></div>) : <span className="muted">none</span>}</dd>
        <dt>Votes</dt><dd><VoteBar f={p.votes.for} a={p.votes.against} q={p.votes.quorumRequired || cfg?.quorum || 2} /> {p.votes.for}/{p.votes.quorumRequired} approvals{p.votes.against ? ` · ${p.votes.against} against` : ''}
          {p.votes.list.map((v: any) => <div key={v.memberId} className="small"><Badge s={v.decision} /> {v.memberName}{v.comment ? ` — “${v.comment}”` : ''} <TxLink hash={v.txHash} /></div>)}</dd>
        <dt>Window closes in</dt><dd>{countdown(p.window.expiresAt)}{p.window.extensionCount ? ` · extended ${p.window.extensionCount}×` : ''}</dd>
      </dl>

      {p.canVote ? (
        <div className="form">
          <Field label="Comment" hint="Required to reject. Written on-chain with your vote."><input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="UTR matches the statement" /></Field>
          <div className="row">
            <Btn variant="primary" busy={!!step} onClick={() => vote(true)}>✓ Approve</Btn>
            <Btn variant="danger" busy={!!step} onClick={() => vote(false)}>✕ Reject</Btn>
            {!isDep && <Btn busy={!!step} onClick={extend} title="Uses the comment as the reason">⏱ Extend window</Btn>}
          </div>
        </div>
      ) : p.myVote ? <Notice kind="info">You voted <b>{p.myVote}</b>. Waiting for other members.</Notice>
        : p.awaitingPayoutProof ? <Notice kind="warn">Funds are locked. Voting opens when the client submits the payout proof.</Notice> : null}

      {step && <Notice kind="info">{step} {sentTx && <TxLink hash={sentTx} />}</Notice>}
      {sentTx && !step && <Notice kind="warn">Your vote transaction is on-chain but not yet recorded by the API. <Btn className="sm" onClick={retry}>Record it now</Btn></Notice>}
      <div><button className="btn ghost sm" onClick={() => setShowLog(!showLog)}>{showLog ? 'Hide' : 'Show'} timeline</button>
        {showLog && <div className="timeline">{p.timeline.map((t: any, i: number) => <div key={i}>{new Date(t.createdAt).toLocaleTimeString()} · {t.message}</div>)}</div>}</div>
    </div>
  );
}

function WalletQueue({ items, token, reload }: { items: any[]; token: string; reload: () => void }) {
  if (!items.length) return <Empty>No wallets registered yet. They appear when a client completes onboarding.</Empty>;
  return <div style={{ display: 'grid', gap: 12 }}>{[...items].sort((a, b) => (a.status === 'PENDING' ? -1 : 1) - (b.status === 'PENDING' ? -1 : 1)).map((w) => <WalletRow key={w.walletId} w={w} token={token} reload={reload} />)}</div>;
}

function WalletRow({ w, token, reload }: { w: any; token: string; reload: () => void }) {
  const [hash, setHash] = useState('');
  const [fileName, setFileName] = useState('');
  const [until, setUntil] = useState(() => { const d = new Date(); d.setFullYear(d.getFullYear() + 1); return d.toISOString().slice(0, 10); });
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const decide = async (action: 'approve' | 'reject' | 'revoke') => {
    setBusy(action);
    try {
      if (action === 'approve') {
        if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('Choose the KYC evidence file (or paste its 32-byte hash).');
        toast('Sending registerPartner + setIdentity on-chain… this can take up to a minute.');
      }
      if (action === 'revoke') toast('Sending revokeIdentity + removePartner on-chain…');
      const body = action === 'approve' ? { claimsHash: hash, validUntil: new Date(`${until}T23:59:59Z`).toISOString() } : { reason };
      await api('POST', `/dao/wallets/${w.walletId}/${action}`, { token, body });
      toast(`Wallet ${action}d`, 'good'); reload();
    } catch (e: any) { toast(e.message, 'bad'); } finally { setBusy(null); }
  };

  return (
    <Card>
      <div className="row"><b>{w.client?.name || 'unassigned'}</b><span className="muted">{w.label}</span><AddrLink a={w.address} /><span style={{ marginLeft: 'auto' }}><Badge s={w.status} /></span></div>
      {w.status === 'PENDING' && (
        <div className="form" style={{ marginTop: 10 }}>
          <Field label="KYC evidence file" hint={hash ? `claimsHash ${hash.slice(0, 14)}…` : 'Its SHA-256 becomes claimsHash on-chain'}>
            <input type="file" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setHash(await sha256File(f)); setFileName(f.name); } }} />
          </Field>
          <Field label="…or paste claimsHash"><input value={hash} onChange={(e) => setHash(e.target.value.trim())} placeholder="0x…64 hex" /></Field>
          <Field label="KYC valid until"><input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></Field>
          <div className="row"><Btn variant="primary" busy={busy === 'approve'} onClick={() => decide('approve')}>✓ Whitelist (on-chain)</Btn></div>
          <Field label="Reason (to reject)"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <div><Btn variant="danger" busy={busy === 'reject'} disabled={!reason} onClick={() => decide('reject')}>Reject</Btn></div>
          {fileName && <small className="muted">Evidence: {fileName}</small>}
        </div>
      )}
      {w.status === 'ACTIVE' && (
        <div className="row" style={{ marginTop: 10 }}>
          <input className="inp" style={{ maxWidth: 280 }} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason to revoke" />
          <Btn variant="danger" busy={busy === 'revoke'} disabled={!reason} onClick={() => decide('revoke')}>Revoke</Btn>
          <span className="muted small">by {w.decidedBy}</span>
        </div>
      )}
      {(w.status === 'REJECTED' || w.status === 'REVOKED') && <div className="muted small">{w.reason}</div>}
    </Card>
  );
}
