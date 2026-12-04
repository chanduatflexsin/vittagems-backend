import { ReactNode, useState } from 'react';
import { EXPLORER } from '../lib/api';
import { short } from '../lib/wallet';

export const Card = ({ title, sub, right, children, className = '' }: { title?: ReactNode; sub?: ReactNode; right?: ReactNode; children?: ReactNode; className?: string }) => (
  <section className={`card ${className}`}>
    {(title || right) && (
      <header className="card-h">
        <div><h3>{title}</h3>{sub && <p className="muted">{sub}</p>}</div>
        {right}
      </header>
    )}
    {children}
  </section>
);

const TONE: Record<string, string> = {
  ACTIVE: 'good', MINTED: 'good', SETTLED: 'good', CONFIRMED: 'good', EXECUTED: 'good', TRUE: 'good', OK: 'good', APPROVE: 'good',
  PENDING: 'warn', PENDING_VERIFICATION: 'warn', PENDING_MINT_APPROVAL: 'warn', AWAITING_APPROVAL: 'warn', LOCKED: 'warn', LOCK_PENDING: 'warn',
  PAYOUT_SUBMITTED: 'warn', QUEUED: 'warn', SUBMITTED: 'warn', ON_HOLD: 'warn', TRANSFERRED: 'info',
  REJECTED: 'bad', EXPIRED: 'bad', FAILED: 'bad', REVOKED: 'bad', REJECT: 'bad', RELEASED: 'info', NOT_REGISTERED: 'muted',
};
export const Badge = ({ s, label }: { s: string; label?: string }) => <span className={`badge ${TONE[s] || 'muted'}`}>{(label || s).replace(/_/g, ' ')}</span>;

export const Btn = ({ busy, variant = 'default', children, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; variant?: 'default' | 'primary' | 'danger' | 'ghost' }) => (
  <button {...p} disabled={p.disabled || busy} className={`btn ${variant} ${p.className || ''}`}>{busy && <span className="spin" />}{children}</button>
);

export const Field = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => (
  <label className="field"><span>{label}</span>{children}{hint && <small className="muted">{hint}</small>}</label>
);

export const Notice = ({ kind = 'info', children }: { kind?: 'info' | 'good' | 'warn' | 'bad'; children: ReactNode }) => <div className={`notice ${kind}`}>{children}</div>;

export const Empty = ({ children }: { children: ReactNode }) => <div className="empty">{children}</div>;

export function Mono({ v, copy = true, n = 6 }: { v?: string | null; copy?: boolean; n?: number }) {
  const [ok, setOk] = useState(false);
  if (!v) return <span className="muted">—</span>;
  return (
    <span className="mono" title={v} onClick={copy ? () => { navigator.clipboard?.writeText(v); setOk(true); setTimeout(() => setOk(false), 1200); } : undefined} style={copy ? { cursor: 'copy' } : undefined}>
      {short(v, n, 4)}{ok ? ' ✓' : ''}
    </span>
  );
}

export const TxLink = ({ hash, label }: { hash?: string | null; label?: string }) =>
  hash ? <a className="tx" href={`${EXPLORER}/tx/${hash}`} target="_blank" rel="noreferrer" title={hash}>{label ? `${label} ` : ''}{short(hash, 8, 6)} ↗</a> : <span className="muted">—</span>;

export const AddrLink = ({ a }: { a?: string | null }) =>
  a ? <a className="tx" href={`${EXPLORER}/address/${a}`} target="_blank" rel="noreferrer" title={a}>{short(a)} ↗</a> : <span className="muted">—</span>;

export function Steps({ steps, current }: { steps: { label: string; sub?: string }[]; current: number }) {
  return (
    <ol className="steps">
      {steps.map((s, i) => (
        <li key={s.label} className={i < current ? 'done' : i === current ? 'now' : ''}>
          <span className="dot">{i < current ? '✓' : i + 1}</span>
          <div><b>{s.label}</b>{s.sub && <small>{s.sub}</small>}</div>
        </li>
      ))}
    </ol>
  );
}

export const Stat = ({ label, value, sub }: { label: string; value: ReactNode; sub?: ReactNode }) => (
  <div className="stat"><span>{label}</span><b>{value}</b>{sub && <small>{sub}</small>}</div>
);

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { id: T; label: string; badge?: number }[]; value: T; onChange: (t: T) => void }) {
  return (
    <nav className="tabs">
      {tabs.map((t) => (
        <button key={t.id} className={value === t.id ? 'on' : ''} onClick={() => onChange(t.id)}>
          {t.label}{!!t.badge && <span className="pill">{t.badge}</span>}
        </button>
      ))}
    </nav>
  );
}

export const VoteBar = ({ f, a, q }: { f: number; a: number; q: number }) => (
  <span className="votebar" title={`${f} approvals, ${a} rejections, ${q} needed`}>
    {Array.from({ length: Math.max(q, 1) }).map((_, i) => <i key={i} className={i < f ? 'for' : ''} />)}
    {Array.from({ length: a }).map((_, i) => <i key={`a${i}`} className="against" />)}
  </span>
);
