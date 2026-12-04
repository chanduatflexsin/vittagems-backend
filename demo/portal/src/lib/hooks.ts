import { useCallback, useEffect, useRef, useState } from 'react';

/** Load `fn` now and every `ms`; `reload()` forces a refresh. Errors are surfaced, not swallowed. */
export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const ref = useRef(fn);
  ref.current = fn;
  const reload = useCallback(async () => {
    try { setData(await ref.current()); setError(null); } catch (e: any) { setError(e.message); } finally { setLoading(false); }
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setLoading(true); reload(); const t = setInterval(reload, ms); return () => clearInterval(t); }, [ms, reload, ...deps]);
  return { data, error, loading, reload };
}

export function useTick(ms = 1000) {
  const [, set] = useState(0);
  useEffect(() => { const t = setInterval(() => set((n) => n + 1), ms); return () => clearInterval(t); }, [ms]);
}

export const countdown = (iso?: string | null) => {
  if (!iso) return '—';
  const s = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
  if (s <= 0) return 'closed';
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
