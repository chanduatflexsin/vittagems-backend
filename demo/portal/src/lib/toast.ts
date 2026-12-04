import { useEffect, useState } from 'react';

export interface ToastMsg { id: number; text: string; kind: 'info' | 'good' | 'bad' }
let id = 0;
let items: ToastMsg[] = [];
const subs = new Set<() => void>();
export function toast(text: string, kind: ToastMsg['kind'] = 'info') {
  const t = { id: ++id, text, kind };
  items = [...items, t];
  subs.forEach((s) => s());
  setTimeout(() => { items = items.filter((x) => x.id !== t.id); subs.forEach((s) => s()); }, 6000);
}
export function useToasts() {
  const [, f] = useState(0);
  useEffect(() => { const s = () => f((n) => n + 1); subs.add(s); return () => { subs.delete(s); }; }, []);
  return items;
}
