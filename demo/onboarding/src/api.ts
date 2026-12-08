export const DEFAULT_API = (import.meta.env.VITE_API_URL as string) || 'http://localhost:5001/api/v1';

export class ApiError extends Error {
  constructor(message: string, public status: number, public code: string) { super(message); }
}

export interface LogEntry { id: number; method: string; path: string; status: number | 'NET'; ms: number; request?: unknown; response?: unknown }

let seq = 0;
let log: LogEntry[] = [];
const subs = new Set<() => void>();
export const getLog = () => log;
export const clearLog = () => { log = []; subs.forEach((f) => f()); };
export const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export interface Opts { body?: unknown; key?: string; idem?: string; file?: File; quiet?: boolean }

export const getBase = () => localStorage.getItem('ob_api') || DEFAULT_API;
export const setBase = (u: string) => localStorage.setItem('ob_api', u.replace(/\/+$/, ''));

export async function call<T = any>(method: string, path: string, o: Opts = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (o.file) {
    headers['Content-Type'] = o.file.type || 'application/octet-stream';
    headers['X-File-Name'] = encodeURIComponent(o.file.name);
  } else headers['Content-Type'] = 'application/json';
  if (o.key) headers.Authorization = `Bearer ${o.key}`;
  if (o.idem) headers['Idempotency-Key'] = o.idem;
  const t0 = performance.now();
  const push = (status: number | 'NET', response: unknown) => {
    if (o.quiet) return;
    log = [{ id: ++seq, method, path, status, ms: Math.round(performance.now() - t0), request: o.file ? { file: o.file.name, bytes: o.file.size } : o.body, response }, ...log].slice(0, 100);
    subs.forEach((f) => f());
  };
  let res: Response;
  try {
    res = await fetch(getBase() + path, { method, headers, body: o.file ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined) });
  } catch {
    push('NET', { error: 'network error' });
    throw new ApiError(`Can't reach the API at ${getBase()}. Check that the backend is running and the URL is right.`, 0, 'NETWORK');
  }
  const json: any = await res.json().catch(() => ({}));
  push(res.status, json);
  if (!res.ok) throw new ApiError(json?.error?.message || json?.message || `HTTP ${res.status}`, res.status, json?.error?.code || 'ERROR');
  return json.data as T;
}

/** Turn an API error into something a first-time user can act on. */
export function friendly(e: any): string {
  const m: string = e?.message || String(e);
  if (e?.status === 0) return m;
  if (e?.status === 401) return 'The API key was rejected. Paste the key you saved at sign-up (it starts with the prefix shown once).';
  if (e?.status === 403) return `${m} — your wallet may still be waiting for DAO approval (Step 2).`;
  if (e?.status === 409) return `${m} — that reference already exists. Generate a new one.`;
  if (e?.status === 429) return 'Too many requests — wait a few seconds and try again.';
  return m;
}

export const healthUrl = () => new URL(getBase()).origin + '/health';
export const uid = (p: string) => `${p}-${new Date().getFullYear()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
export const short = (v?: string | null) => (v ? `${v.slice(0, 8)}…${v.slice(-6)}` : '—');
