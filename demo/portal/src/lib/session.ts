import { useCallback, useState } from 'react';

export type Role = 'ADMIN' | 'DAO' | 'CLIENT';
export interface Session { token: string; role: Role; address: string; profile: Record<string, any>; expiresAt: number }

const key = (r: Role) => `vg_session_${r}`;

export function loadSession(role: Role): Session | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(key(role)) || 'null') as Session | null;
    return s && s.expiresAt > Date.now() ? s : null;
  } catch { return null; }
}

export function useSession(role: Role) {
  const [session, setS] = useState<Session | null>(() => loadSession(role));
  const set = useCallback((login: { token: string; address: string; profile: Record<string, any>; expiresIn: number }) => {
    const s: Session = { token: login.token, role, address: login.address, profile: login.profile, expiresAt: Date.now() + login.expiresIn * 1000 };
    sessionStorage.setItem(key(role), JSON.stringify(s));
    setS(s);
  }, [role]);
  const clear = useCallback(() => { sessionStorage.removeItem(key(role)); setS(null); }, [role]);
  return { session, set, clear };
}
