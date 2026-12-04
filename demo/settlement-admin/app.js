/* ─────────────────────────────────────────────────────────────────────────
 * Settlement Layer (DOA/Admin) console
 *
 * Independent of the partner portal: its own state, API client and logic.
 * Two credentials, matching the API's two administrative roles:
 *   KYC admin key    Authorization: Bearer <KYC_ADMIN_API_KEY>  (sign-in; KYC attest/revoke)
 *   DAO member token X-DAO-Token                                (whitelist wallets; vote)
 *
 * Partner onboarding = a client's whitelisted-wallet request. Approving it
 * whitelists the wallet as the acting DAO member and attests KYC on-chain with
 * the SHA-256 of the reviewed application as the evidence hash.
 * ───────────────────────────────────────────────────────────────────────── */

const LS_KEY = 'vg_admin_console_v1';          // base URL, DAO members, filters
const SS_ADMIN_KEY = 'vg_admin_kyc_key';       // KYC admin key: this tab session only
const REGISTRY_KEY = 'vg_settlement_onboarding_v1'; // application details written by the partner portal
const REFRESH_MS = 4000;
const KYC_TTL_MS = 30000;
const DEMO_MEMBERS = ['Priya (Compliance)', 'Rahul (Treasury)', 'Meera (Audit)'];
const DEFAULT_BASE = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? 'http://localhost:3000/api/v1'
  : 'https://settlement.vittagems.com/api/v1';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };

/* ── state ─────────────────────────────────────────────────────────────── */
const defaults = () => ({ baseUrl: DEFAULT_BASE, members: [], activeMemberId: null, daoFilter: 'MINE', onbFilter: 'OPEN', partnerFilter: '' });
let state = { ...defaults(), ...(read(LS_KEY) || {}) };
let adminKey = (() => { try { return sessionStorage.getItem(SS_ADMIN_KEY) || ''; } catch { return ''; } })();
function save() { try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch {} }

const live = {
  daoConfig: null, proposals: [], needsMyVote: 0, wallets: [], walletsPending: 0,
  kyc: {},                       // address(lower) → { isVerified, validUntil, claimsHash, at, error }
  openDocs: new Set(), docUrls: {}, selectedPartner: null, busy: new Set(),
};
const drafts = {};

/* ── helpers ───────────────────────────────────────────────────────────── */
const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '—');
const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (iso) => new Date(iso).toLocaleString();
const ago = (iso) => { const s = Math.round((Date.now() - new Date(iso)) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`; };
const memberName = (n) => String(n || '').replace(/ #\w+$/, '');
function toast(msg, kind = 'info') {
  const el = document.createElement('div'); el.className = `toast ${kind}`; el.textContent = msg;
  $('#toasts').appendChild(el); setTimeout(() => el.remove(), 6000);
}
const signedIn = () => !!adminKey;
const daoOn = () => !!live.daoConfig?.enabled;
const activeMember = () => state.members.find((m) => m.id === state.activeMemberId) || state.members[0] || null;
const registry = () => read(REGISTRY_KEY) || {};
const profileFor = (address) => registry()[String(address).toLowerCase()] || null;
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return '0x' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function setHTML(el, html) { if (!el || el.__html === html) return; el.__html = html; el.innerHTML = html; }
function guarded(sel, fn) {
  const el = $(sel), a = document.activeElement;
  if (el && a && el.contains(a) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName)) return;
  fn();
}

/* ── API client ────────────────────────────────────────────────────────── */
async function api(method, path, { body, dao, admin, key } = {}) {
  const url = state.baseUrl.replace(/\/$/, '') + path;
  const headers = { 'Content-Type': 'application/json' };
  if (dao) headers['X-DAO-Token'] = dao;
  if (admin) headers.Authorization = `Bearer ${key || adminKey}`;
  let res, json;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    json = await res.json().catch(() => ({}));
  } catch {
    throw new Error(`Network error — is the Settlement API running at ${state.baseUrl}?`);
  }
  if (!res.ok) {
    const err = new Error(json?.error?.message || json?.message || `HTTP ${res.status}`);
    err.status = res.status; err.code = json?.error?.code; throw err;
  }
  return json;
}

/* ── session ───────────────────────────────────────────────────────────── */
async function signIn(baseUrl, key) {
  state.baseUrl = baseUrl.replace(/\/$/, ''); save();
  // Any address works as a probe: only 401/503 say the key itself is unusable.
  try {
    await api('GET', '/admin/partners/0x0000000000000000000000000000000000000001/kyc', { admin: true, key });
  } catch (e) {
    if (e.status === 401 || e.code === 'KYC_ADMIN_NOT_CONFIGURED' || e.message.startsWith('Network error')) throw e;
  }
  adminKey = key;
  try { sessionStorage.setItem(SS_ADMIN_KEY, key); } catch {}
  toast('Signed in to the Settlement Layer admin console', 'ok');
  render(); showTab('overview'); refreshAll();
}

function signOut() {
  adminKey = '';
  try { sessionStorage.removeItem(SS_ADMIN_KEY); } catch {}
  live.kyc = {}; live.proposals = []; live.wallets = [];
  render(); showTab('signin');
}

/* ── loaders ───────────────────────────────────────────────────────────── */
async function checkHealth() {
  const conn = $('#conn'), txt = $('#conn-text');
  conn.className = 'conn';
  try {
    const j = await (await fetch(`${new URL(state.baseUrl).origin}/health`)).json();
    if (j.status !== 'ok') throw new Error();
    conn.classList.add(signedIn() ? 'ok' : 'warn'); txt.textContent = signedIn() ? 'API online · admin' : 'API online · signed out';
  } catch { conn.classList.add('bad'); txt.textContent = 'API unreachable'; }
  await loadDaoConfig();
}

async function loadDaoConfig() {
  const el = $('#dao-mode'), txt = $('#dao-mode-text');
  el.className = 'conn';
  try {
    live.daoConfig = (await api('GET', '/dao/config')).data;
    if (live.daoConfig.enabled) {
      el.classList.add(live.daoConfig.quorumReachable ? 'ok' : 'warn');
      txt.textContent = `DAO on · ${live.daoConfig.activeMembers} member(s) · quorum ${live.daoConfig.quorum}`;
    } else { el.classList.add('warn'); txt.textContent = 'DAO verification off'; }
  } catch { live.daoConfig = null; el.classList.add('bad'); txt.textContent = 'DAO status unknown'; }
}

function dropInvalidMember(m) {
  toast(`${memberName(m.name)}'s DAO token is no longer valid — removed`, 'warn');
  state.members = state.members.filter((x) => x.id !== m.id);
  state.activeMemberId = state.members[0]?.id || null; save();
}

async function loadWallets() {
  const m = activeMember();
  if (!m) { live.wallets = []; live.walletsPending = 0; return; }
  try {
    const r = await api('GET', '/dao/wallets', { dao: m.token });
    live.wallets = r.data.items; live.walletsPending = r.data.pending;
  } catch (e) { if (e.status === 401) dropInvalidMember(m); }
}

async function loadProposals() {
  const m = activeMember();
  if (!m || !daoOn()) { live.proposals = []; live.needsMyVote = 0; return; }
  try {
    const r = await api('GET', '/dao/proposals', { dao: m.token });
    live.proposals = r.data.items; live.needsMyVote = r.data.needsMyVote;
  } catch (e) { if (e.status === 401) dropInvalidMember(m); }
}

/** On-chain KYC for wallets that matter for onboarding, cached briefly. */
async function loadKyc(force = false) {
  if (!signedIn()) return;
  const targets = live.wallets.filter((w) => w.status === 'ACTIVE' || w.status === 'PENDING').map((w) => w.address.toLowerCase());
  await Promise.all(targets.map(async (a) => {
    const c = live.kyc[a];
    if (!force && c && Date.now() - c.at < KYC_TTL_MS) return;
    try { live.kyc[a] = { ...(await api('GET', `/admin/partners/${a}/kyc`, { admin: true })).data, at: Date.now() }; }
    catch (e) {
      if (e.status === 401) { toast('KYC admin key rejected — sign in again', 'bad'); signOut(); return; }
      live.kyc[a] = { isVerified: false, error: e.message, at: Date.now() };
    }
  }));
}

let refreshing = false;
async function refreshAll() {
  if (refreshing || !signedIn()) return;
  refreshing = true;
  try {
    await loadWallets();
    await Promise.all([loadProposals(), loadKyc()]);
    render();
  } finally { refreshing = false; }
}

/* ── partners (derived) ────────────────────────────────────────────────── */
/**
 * Onboarding state for one wallet request:
 *   IN_REVIEW → wallet awaiting whitelist   KYC_PENDING → whitelisted, KYC not attested
 *   APPROVED  → whitelisted + KYC verified  REJECTED / REVOKED → closed
 */
function walletOnboarding(w) {
  if (w.status === 'PENDING') return 'IN_REVIEW';
  if (w.status === 'REJECTED') return 'REJECTED';
  if (w.status === 'REVOKED') return 'REVOKED';
  const k = live.kyc[w.address.toLowerCase()];
  if (!k) return 'CHECKING';
  return k.isVerified ? 'APPROVED' : 'KYC_PENDING';
}
const OPEN = ['IN_REVIEW', 'KYC_PENDING'];
const CLOSED = ['REJECTED', 'REVOKED'];

function partners() {
  const map = new Map();
  for (const w of live.wallets) {
    const id = w.client?.id || `wallet:${w.walletId}`;
    if (!map.has(id)) map.set(id, { id, name: w.client?.name || 'Unassigned', wallets: [], proposals: [] });
    map.get(id).wallets.push(w);
  }
  for (const p of live.proposals) {
    if (!map.has(p.client.id)) map.set(p.client.id, { id: p.client.id, name: p.client.name, wallets: [], proposals: [] });
    map.get(p.client.id).proposals.push(p);
  }
  for (const x of map.values()) {
    const states = x.wallets.map(walletOnboarding);
    x.status = ['IN_REVIEW', 'KYC_PENDING', 'APPROVED', 'CHECKING', 'REVOKED', 'REJECTED'].find((s) => states.includes(s)) || 'UNKNOWN';
    x.profile = x.wallets.map((w) => profileFor(w.address)).find(Boolean) || null;
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/* ── actions ───────────────────────────────────────────────────────────── */
function requireMember() {
  const m = activeMember();
  if (!m) { toast('Register or select a DAO member first (Members & Settings)', 'warn'); showTab('settings'); }
  return m;
}

async function attestKyc(address, { months = 12, reason = 'onboarding approval' } = {}) {
  const m = activeMember();
  const profile = profileFor(address);
  const reviewedAt = new Date().toISOString();
  const evidence = { address: address.toLowerCase(), profile, reviewedBy: memberName(m?.name) || 'admin', reviewedAt, reason };
  const claimsHash = await sha256Hex(JSON.stringify(evidence));
  const validUntil = Math.floor(Date.now() / 1000) + Math.round(Number(months) * 30.44 * 86400);
  const r = await api('POST', `/admin/partners/${address}/kyc`, { admin: true, body: { validUntil, claimsHash } });
  // Keep the exact evidence next to the application so the hash can be re-derived later.
  try {
    const reg = registry();
    const k = address.toLowerCase();
    reg[k] = { ...(reg[k] || { address }), kycReview: { evidence, claimsHash, validUntil, txHash: r.data.txHash } };
    localStorage.setItem(REGISTRY_KEY, JSON.stringify(reg));
  } catch {}
  live.kyc[address.toLowerCase()] = { isVerified: true, validUntil: String(validUntil), claimsHash, at: Date.now() };
  return r.data;
}

async function withBusy(key, fn) {
  if (live.busy.has(key)) return;
  live.busy.add(key); render();
  try { await fn(); } catch (e) { toast(e.message, 'bad'); }
  finally { live.busy.delete(key); render(); }
}

function approveOnboarding(walletId) {
  const w = live.wallets.find((x) => x.walletId === walletId); if (!w) return;
  const m = requireMember(); if (!m) return;
  const months = drafts[`months:${walletId}`] || 12;
  return withBusy(walletId, async () => {
    if (w.status === 'PENDING') {
      await api('POST', `/dao/wallets/${walletId}/approve`, { dao: m.token, body: {} });
      toast(`Wallet ${short(w.address)} whitelisted by ${memberName(m.name)}`, 'ok');
    }
    toast('Attesting KYC on-chain…', 'info');
    try {
      const k = await attestKyc(w.address, { months });
      toast(`${w.client?.name || 'Partner'} approved — KYC attested (tx ${short(k.txHash)})`, 'ok');
    } catch (e) {
      toast(`Wallet is whitelisted but KYC attestation failed: ${e.message}. Retry with "Attest KYC".`, 'bad');
    }
    await loadWallets(); await loadKyc(true);
  });
}

function rejectOnboarding(walletId, action = 'reject') {
  const w = live.wallets.find((x) => x.walletId === walletId); if (!w) return;
  const m = requireMember(); if (!m) return;
  const reason = (drafts[`reason:${walletId}`] || '').trim();
  if (!reason) { toast(`Enter a reason to ${action}`, 'warn'); return; }
  return withBusy(walletId, async () => {
    const r = await api('POST', `/dao/wallets/${walletId}/${action}`, { dao: m.token, body: { reason } });
    delete drafts[`reason:${walletId}`];
    toast(`Wallet ${short(r.data.address)} is now ${r.data.status}`, 'warn');
    await Promise.all([loadWallets(), loadDaoConfig()]);
  });
}

function retryKyc(walletId) {
  const w = live.wallets.find((x) => x.walletId === walletId); if (!w) return;
  return withBusy(walletId, async () => {
    const k = await attestKyc(w.address, { months: drafts[`months:${walletId}`] || 12 });
    toast(`KYC attested for ${short(w.address)} (tx ${short(k.txHash)})`, 'ok');
  });
}

function revokeKyc(walletId) {
  const w = live.wallets.find((x) => x.walletId === walletId); if (!w) return;
  if (!confirm(`Revoke on-chain KYC for ${w.address}? The partner will be blocked from all settlement operations.`)) return;
  return withBusy(walletId, async () => {
    const r = await api('DELETE', `/admin/partners/${w.address}/kyc`, { admin: true });
    live.kyc[w.address.toLowerCase()] = { isVerified: false, validUntil: '0', at: Date.now() };
    toast(`KYC revoked (tx ${short(r.data.txHash)})`, 'warn');
  });
}

async function castVote(pid, decision) {
  const m = requireMember(); if (!m) return;
  const comment = (drafts[`vote:${pid}`] || '').trim();
  if (decision === 'REJECT' && !comment) { toast('A comment is required to reject', 'warn'); return; }
  await withBusy(pid, async () => {
    const r = await api('POST', `/dao/proposals/${pid}/votes`, { dao: m.token, body: { decision, comment: comment || undefined } });
    delete drafts[`vote:${pid}`];
    const p = r.data;
    toast(p.state === 'PENDING'
      ? `${memberName(m.name)} voted ${decision} (${p.votes.for}/${p.votes.quorumRequired} approvals)`
      : `${p.referenceId} ${p.state}: ${p.outcome.resolutionMessage}`, p.state === 'APPROVED' ? 'ok' : p.state === 'PENDING' ? 'info' : 'warn');
    await loadProposals();
  });
}

async function extendProposal(pid) {
  const m = requireMember(); if (!m) return;
  const reason = (drafts[`vote:${pid}`] || '').trim();
  if (!reason) { toast('Enter a reason for the extension in the comment box', 'warn'); return; }
  await withBusy(pid, async () => {
    const r = await api('POST', `/dao/proposals/${pid}/extend`, { dao: m.token, body: { reason } });
    delete drafts[`vote:${pid}`];
    toast(`Window extended (${r.data.window.extensionCount}/${r.data.window.maxExtensions})`, 'ok');
    await loadProposals();
  });
}

async function loadDocPreview(docId) {
  const m = activeMember(); if (!m) return;
  if (live.docUrls[docId]) { live.openDocs.add(docId); render(); return; }
  try {
    const res = await fetch(`${state.baseUrl.replace(/\/$/, '')}/dao/documents/${docId}`, { headers: { 'X-DAO-Token': m.token } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    live.docUrls[docId] = URL.createObjectURL(await res.blob());
    live.openDocs.add(docId); render();
  } catch (e) { toast(`Could not open the document: ${e.message}`, 'bad'); }
}

async function registerMember(name) {
  const r = await api('POST', '/dao/members', { body: { name: `${name} #${Date.now().toString(36).slice(-4)}` } });
  state.members.push({ id: r.data.memberId, name, token: r.data.token });
  if (!state.activeMemberId) state.activeMemberId = r.data.memberId;
  save();
}

async function addDemoMembers() {
  const have = new Set(state.members.map((m) => m.name));
  let added = 0;
  for (const name of DEMO_MEMBERS) { if (!have.has(name)) { await registerMember(name); added++; } }
  await loadDaoConfig(); await refreshAll();
  toast(added ? `Added ${added} DAO member(s)` : 'Demo members already added', 'ok');
}

/* ── rendering ─────────────────────────────────────────────────────────── */
const SPIN = ['LOCK_PENDING', 'BURN_PENDING', 'RELEASE_PENDING', 'CHECKING'];
const LABEL = { IN_REVIEW: 'IN REVIEW', KYC_PENDING: 'KYC PENDING', PENDING_VOTE: 'AWAITING VOTES', CHECKING: 'CHECKING' };
const badge = (s, label) => `<span class="badge ${esc(s)}">${SPIN.includes(s) ? '<span class="spin"></span>' : ''}${esc(label || LABEL[s] || s)}</span>`;
const walletBadge = (w) => badge(w.status === 'PENDING' ? 'PENDING_WALLET' : w.status, w.status);
const txLink = (h, label) => (h ? `<span class="txrow" title="${esc(h)}">${label ? `<b>${esc(label)}</b> ` : ''}${short(h)}</span>` : '');
const countdown = (iso) => (iso ? `<span class="countdown" data-expires="${esc(iso)}">…</span>` : '');
function kycBadge(address) {
  const k = live.kyc[String(address).toLowerCase()];
  if (!k) return badge('UNKNOWN', 'NOT CHECKED');
  if (k.error) return `<span title="${esc(k.error)}">${badge('UNKNOWN', 'KYC ?')}</span>`;
  return k.isVerified ? badge('KYC_VERIFIED', 'KYC VERIFIED') : badge('KYC_PENDING', 'NO KYC');
}
function voteBar(v) {
  const q = v.quorumRequired || live.daoConfig?.quorum || 2;
  const cells = [];
  for (let i = 0; i < q; i++) cells.push(`<i class="${i < v.votesFor ? 'for' : ''}"></i>`);
  for (let i = 0; i < (v.votesAgainst || 0); i++) cells.push('<i class="against"></i>');
  return `<span class="votebar">${cells.join('')}</span>`;
}

function render() {
  const inn = signedIn();
  $('#nav-guest').classList.toggle('hidden', inn);
  $('#nav-admin').classList.toggle('hidden', !inn);
  $('#who').classList.toggle('hidden', !inn);
  $('#who-name').textContent = memberName(activeMember()?.name) || 'none selected';
  guarded('#form-signin', () => { $('#form-signin').baseUrl.value = state.baseUrl; });
  if (!inn) return;

  const ps = partners();
  const onbOpen = live.wallets.filter((w) => OPEN.includes(walletOnboarding(w))).length;
  setPill('#onb-badge', onbOpen); setPill('#wallet-badge', live.walletsPending); setPill('#dao-badge', live.needsMyVote);
  $('#member-banner').classList.toggle('hidden', !!activeMember());

  renderOverview(ps);
  guarded('#onb-list', renderOnboarding);
  guarded('#wallets-card', renderWallets);
  renderDaoHeader(ps);
  guarded('#dao-list', renderDaoList);
  renderPartners(ps);
  renderSettings();
  tickCountdowns();
}
function setPill(sel, n) { const el = $(sel); el.textContent = n; el.classList.toggle('hidden', !n); }

function renderOverview(ps) {
  const pending = live.proposals.filter((p) => p.state === 'PENDING');
  const approvedN = ps.filter((p) => p.status === 'APPROVED').length;
  const states = live.wallets.map(walletOnboarding);
  const cards = [
    ['Onboarding in review', states.filter((s) => s === 'IN_REVIEW').length, 'wallets awaiting whitelist'],
    ['KYC pending', states.filter((s) => s === 'KYC_PENDING').length, 'whitelisted, not attested'],
    ['Active partners', approvedN, `${ps.length} partners total`],
    ['DAO proposals open', pending.length, `${live.needsMyVote} need my vote`],
    ['Value awaiting DAO', `$${fmt(pending.reduce((a, p) => a + Number(p.amount || 0), 0))}`, `${pending.filter((p) => p.type === 'DEPOSIT').length} mints · ${pending.filter((p) => p.type === 'WITHDRAWAL').length} burns`],
  ];
  setHTML($('#stats'), cards.map(([l, v, s]) => `<div class="stat"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${s}</div></div>`).join(''));

  const todo = [
    ...live.wallets.filter((w) => OPEN.includes(walletOnboarding(w))).map((w) => ({ tab: 'onboarding', at: w.createdAt, text: `${walletOnboarding(w) === 'IN_REVIEW' ? 'Review onboarding' : 'Attest KYC'} · ${w.client?.name || 'partner'} · ${short(w.address)}`, s: walletOnboarding(w) })),
    ...live.proposals.filter((p) => p.canVote).map((p) => ({ tab: 'dao', at: p.createdAt, text: `Vote · ${p.type.toLowerCase()} $${fmt(p.amount)} · ${p.client.name} · ${p.referenceId}`, s: 'PENDING_VOTE' })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
  setHTML($('#todo'), todo.length
    ? todo.map((x) => `<div class="item todo-item" data-goto="${x.tab}"><div>${esc(x.text)} ${badge(x.s)}</div><div class="when">${ago(x.at)}</div></div>`).join('')
    : '<div class="muted">Nothing is waiting on you.</div>');

  const act = live.proposals.flatMap((p) => p.timeline.map((e) => ({ at: e.createdAt, text: `${p.client.name} · ${p.referenceId}: ${e.message.replace(/ #\w+/g, '')}`, s: e.type })))
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12);
  setHTML($('#activity'), act.length
    ? act.map((x) => `<div class="item"><div>${esc(x.text)}</div><div class="when">${ago(x.at)}</div></div>`).join('')
    : `<div class="muted">${activeMember() ? 'No partner activity yet.' : 'Select a DAO member to load activity.'}</div>`);
}

function onboardingCard(w) {
  const s = walletOnboarding(w);
  const p = profileFor(w.address);
  const busy = live.busy.has(w.walletId);
  const k = live.kyc[w.address.toLowerCase()];
  const profileRows = p
    ? `<dt>Registration no.</dt><dd>${esc(p.registrationNo || '—')}</dd>
       <dt>Country</dt><dd>${esc(p.country || '—')}</dd>
       <dt>Business type</dt><dd>${esc(p.businessType || '—')}</dd>
       <dt>Contact</dt><dd>${esc(p.contactName || '—')}${p.contactEmail ? ` · ${esc(p.contactEmail)}` : ''}</dd>
       <dt>Monthly volume</dt><dd>${p.monthlyVolume ? `$${fmt(p.monthlyVolume)}` : '—'}</dd>
       <dt>Corridors</dt><dd>${esc(p.corridors || '—')}</dd>
       <dt>Submitted</dt><dd>${p.submittedAt ? when(p.submittedAt) : '—'}</dd>`
    : '<dt>Application</dt><dd class="waiting">No application details on record — registered directly through the API. Verify the partner off-platform before approving.</dd>';

  const checks = `<div class="check-list">
      <div class="row"><span>Wallet whitelist</span>${walletBadge(w)}</div>
      <div class="row"><span>On-chain KYC</span>${kycBadge(w.address)}</div>
      ${k?.isVerified && k.validUntil !== '0' ? `<div class="row"><span>KYC valid until</span><span class="mono">${new Date(Number(k.validUntil) * 1000).toLocaleDateString()}</span></div>` : ''}
      ${w.decidedBy ? `<div class="row"><span>Decided by</span><span>${esc(memberName(w.decidedBy))} · ${w.decidedAt ? ago(w.decidedAt) : ''}</span></div>` : ''}
      ${w.reason ? `<div class="row"><span>Reason</span><span>${esc(w.reason)}</span></div>` : ''}
      ${p?.kycReview ? `<div class="row"><span>Evidence hash</span><span class="mono" title="${esc(p.kycReview.claimsHash)}">${short(p.kycReview.claimsHash)}</span></div>` : ''}
    </div>`;

  const months = `<select data-draft="months:${w.walletId}" title="KYC validity">${[3, 6, 12, 24].map((m) => `<option value="${m}" ${String(drafts[`months:${w.walletId}`] || 12) === String(m) ? 'selected' : ''}>KYC ${m} months</option>`).join('')}</select>`;
  const reason = (ph) => `<input data-draft="reason:${w.walletId}" placeholder="${ph}" value="${esc(drafts[`reason:${w.walletId}`] || '')}" />`;
  const dis = busy ? 'disabled' : '';
  let actions = '';
  if (s === 'IN_REVIEW') {
    actions = `<div class="p-actions">${reason('Reason (required to reject)')}${months}
      <button class="btn approve" data-action="onb-approve" data-id="${w.walletId}" ${dis}>${busy ? 'Working…' : 'Approve & whitelist'}</button>
      <button class="btn reject" data-action="onb-reject" data-id="${w.walletId}" ${dis}>Reject</button></div>`;
  } else if (s === 'KYC_PENDING') {
    actions = `<div class="p-actions">${reason('Reason (required to revoke)')}${months}
      <button class="btn approve" data-action="onb-kyc" data-id="${w.walletId}" ${dis}>${busy ? 'Working…' : 'Attest KYC'}</button>
      <button class="btn reject" data-action="onb-revoke" data-id="${w.walletId}" ${dis}>Revoke wallet</button></div>`;
  } else if (s === 'APPROVED') {
    actions = `<div class="p-actions">${reason('Reason (required to revoke the wallet)')}
      <button class="btn reject" data-action="onb-revoke" data-id="${w.walletId}" ${dis}>Revoke wallet</button>
      <button class="btn reject" data-action="onb-kyc-revoke" data-id="${w.walletId}" ${dis}>Revoke KYC</button></div>`;
  }

  return `<div class="proposal onb-card ${OPEN.includes(s) ? 'needs' : ''}">
    <div class="p-head">
      <div>
        <div class="p-title"><span class="p-amount">${esc(p?.company || w.client?.name || 'Unassigned')}</span>${badge(s)}</div>
        <div class="p-meta">${esc(w.label)} · <span class="mono">${esc(w.address)}</span> · requested ${ago(w.createdAt)}</div>
      </div>
    </div>
    <div class="p-grid">
      <div class="evidence"><h4>Application</h4><dl class="kv">${profileRows}</dl></div>
      <div class="votes"><h4>Checks</h4>${checks}</div>
    </div>
    ${actions}
  </div>`;
}

function renderOnboarding() {
  const all = live.wallets;
  const f = state.onbFilter;
  const match = (w) => { const s = walletOnboarding(w); return f === 'OPEN' ? OPEN.includes(s) : f === 'APPROVED' ? s === 'APPROVED' : f === 'CLOSED' ? CLOSED.includes(s) : true; };
  $('#f-open').textContent = all.filter((w) => OPEN.includes(walletOnboarding(w))).length;
  $('#f-approved').textContent = all.filter((w) => walletOnboarding(w) === 'APPROVED').length;
  $('#f-closed').textContent = all.filter((w) => CLOSED.includes(walletOnboarding(w))).length;
  $$('[data-onb-filter]').forEach((b) => b.classList.toggle('active', b.dataset.onbFilter === f));
  const items = all.filter(match);
  setHTML($('#onb-list'), !activeMember()
    ? '<div class="empty-card">Select or register a DAO member to load onboarding requests.<br /><br /><button class="btn primary" data-goto="settings">Members &amp; Settings</button></div>'
    : items.length ? items.map(onboardingCard).join('') : '<div class="empty-card">No onboarding requests in this view.</div>');
}

function renderWallets() {
  const rows = live.wallets.map((w) => {
    const pending = w.status === 'PENDING';
    const acts = pending
      ? `<input data-draft="reason:${w.walletId}" placeholder="Reason (to reject)" value="${esc(drafts[`reason:${w.walletId}`] || '')}" />
         <button class="btn sm approve" data-action="wallet-approve" data-id="${w.walletId}">Whitelist</button>
         <button class="btn sm reject" data-action="onb-reject" data-id="${w.walletId}">Reject</button>`
      : w.status === 'ACTIVE'
        ? `<input data-draft="reason:${w.walletId}" placeholder="Reason (to revoke)" value="${esc(drafts[`reason:${w.walletId}`] || '')}" />
           <button class="btn sm reject" data-action="onb-revoke" data-id="${w.walletId}">Revoke</button>`
        : `<span class="muted">${esc(w.reason || '')}</span>`;
    return `<div class="wallet-row">
      <div class="who"><strong>${esc(w.client?.name || 'unassigned')}</strong> · ${esc(w.label)}<div class="addr">${esc(w.address)}</div></div>
      <div class="acts">${kycBadge(w.address)}${walletBadge(w)}${acts}</div>
    </div>`;
  });
  setHTML($('#dao-wallets'), !activeMember()
    ? '<div class="muted">Select a DAO member to load wallets.</div>'
    : rows.join('') || '<div class="muted">No wallets registered yet.</div>');
}

function renderDaoHeader(ps) {
  const c = live.daoConfig;
  const cfg = c
    ? (c.enabled
      ? `<span>Quorum</span><b>${c.quorum} of ${c.activeMembers}</b><span>Deposit window</span><b>${c.depositWindowMinutes} min</b>
         <span>Withdrawal window</span><b>${c.withdrawalWindowMinutes} min</b><span>Extensions</span><b>${c.maxExtensions} × ${c.extensionMinutes} min</b>`
      : '<span>DAO verification is <b>disabled</b> on the server. Deposits mint immediately.</span>')
    : '<span>Could not load DAO settings.</span>';
  setHTML($('#dao-config'), cfg); setHTML($('#settings-config'), cfg);
  const m = activeMember();
  setHTML($('#dao-member-chips'), state.members.length
    ? state.members.map((x) => `<button class="chip ${m && x.id === m.id ? 'active' : ''}" data-action="switch-member" data-id="${x.id}">${esc(x.name)}${m && x.id === m.id && live.needsMyVote ? `<span class="n">${live.needsMyVote}</span>` : ''}</button>`).join('')
    : '<button class="btn primary" data-action="add-members">Add demo DAO members</button>');
  $('#f-mine').textContent = live.needsMyVote;
  $('#f-pending').textContent = live.proposals.filter((p) => p.state === 'PENDING').length;
  $$('[data-dao-filter]').forEach((b) => b.classList.toggle('active', b.dataset.daoFilter === state.daoFilter));
  guarded('#dao-partner-filter', () => {
    setHTML($('#dao-partner-filter'), `<option value="">All partners</option>${ps.filter((p) => p.proposals.length).map((p) => `<option value="${esc(p.id)}" ${state.partnerFilter === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}`);
  });
}

function proposalCard(p) {
  const m = activeMember();
  const isDeposit = p.type === 'DEPOSIT';
  const ev = p.evidence;
  const bank = p.withdrawal?.bankDetails || {};
  const evidenceRows = isDeposit
    ? `<dt>Bank reference</dt><dd class="mono">${esc(ev.bankReference || '—')}</dd>
       <dt>Payer</dt><dd>${esc(ev.payerName || '—')}</dd>
       <dt>Notes</dt><dd>${esc(ev.notes || '—')}</dd>
       <dt>Proof hash</dt><dd class="mono">${short(ev.documentHash)}</dd>
       <dt>Mints to</dt><dd class="mono">${short(p.providerAddress)} ${kycBadge(p.providerAddress)}</dd>`
    : `<dt>Pay to</dt><dd>${esc(bank.holder || '—')}</dd>
       <dt>Account · IFSC</dt><dd class="mono">${esc(bank.accountNumber || '—')} · ${esc(bank.ifsc || '—')}</dd>
       <dt>Payout reference</dt><dd class="${ev.payoutReference ? 'mono' : 'waiting'}">${ev.payoutReference ? esc(ev.payoutReference) : 'Waiting for the partner to pay out and report it'}</dd>
       <dt>Locked on-chain</dt><dd class="mono">${p.outcome.lockTxHash ? short(p.outcome.lockTxHash) : '<span class="waiting">locking…</span>'}</dd>
       <dt>From wallet</dt><dd class="mono">${short(p.providerAddress)} ${kycBadge(p.providerAddress)}</dd>`;

  const docs = (p.documents || []).map((d) => {
    const open = live.openDocs.has(d.documentId) && live.docUrls[d.documentId];
    const preview = !open ? '' : d.mimeType.startsWith('image/')
      ? `<div class="doc-preview"><img src="${live.docUrls[d.documentId]}" alt="${esc(d.filename)}" /></div>`
      : `<div class="doc-preview"><iframe src="${live.docUrls[d.documentId]}" title="${esc(d.filename)}"></iframe></div>`;
    return `<div class="doc">
        <span>${d.mimeType.startsWith('image/') ? '🖼️' : d.mimeType === 'application/pdf' ? '📄' : '📎'}</span>
        <span class="name" title="${esc(d.filename)}">${esc(d.filename)}</span>
        <span class="meta">${d.sizeBytes < 1024 ? `${d.sizeBytes} B` : `${Math.round(d.sizeBytes / 1024)} KB`} · ${esc(d.sha256.slice(0, 10))}…</span>
        <button class="btn sm" data-action="doc-view" data-id="${d.documentId}">${open ? 'Hide' : d.viewable ? 'View' : 'Download'}</button>
      </div>${preview}`;
  }).join('');

  const votes = p.votes.list.map((v) => `<div class="vote ${v.decision}"><b>${v.decision === 'APPROVE' ? '✓' : '✕'} ${esc(memberName(v.memberName))}</b> <span class="c">${v.comment ? `“${esc(v.comment)}”` : ''}</span></div>`).join('')
    || '<div class="muted small-inline">No votes yet.</div>';

  const busy = live.busy.has(p.proposalId) ? 'disabled' : '';
  const input = `<input data-draft="vote:${p.proposalId}" placeholder="Comment (required to reject) or extension reason" value="${esc(drafts[`vote:${p.proposalId}`] || '')}" />`;
  const canExtend = p.state === 'PENDING' && p.window.extensionCount < p.window.maxExtensions;
  const extendBtn = canExtend ? `<button class="btn" data-action="dao-extend" data-id="${p.proposalId}" ${busy}>⏱ Extend +${p.window.extensionMinutes}m</button>` : '';
  let actions = '';
  if (p.state === 'PENDING') {
    if (p.canVote) actions = `<div class="p-actions">${input}<button class="btn approve" data-action="vote-approve" data-id="${p.proposalId}" ${busy}>Approve</button><button class="btn reject" data-action="vote-reject" data-id="${p.proposalId}" ${busy}>Reject</button>${extendBtn}</div>`;
    else if (p.myVote) actions = `<div class="p-status wait">You (${esc(memberName(m?.name))}) voted ${p.myVote}. Waiting for other members — ${p.votes.for}/${p.votes.quorumRequired} approvals.</div>${canExtend ? `<div class="p-actions">${input}${extendBtn}</div>` : ''}`;
    else if (p.awaitingPayoutProof) actions = `<div class="p-status wait">Funds are locked. Voting opens when the partner pays the customer and submits the payout reference.</div>${canExtend ? `<div class="p-actions">${input}${extendBtn}</div>` : ''}`;
  } else {
    const good = ['APPROVED', 'EXECUTED'].includes(p.state);
    const tx = [txLink(p.outcome.executeTxHash, isDeposit ? 'mint' : 'burn'), txLink(p.outcome.releaseTxHash, 'release')].join('');
    actions = `<div class="p-status ${good ? 'good' : 'bad'}">${esc(p.outcome.resolutionMessage || p.state)}${tx ? `<div style="margin-top:6px">${tx}</div>` : ''}</div>`;
  }
  const timeline = p.timeline.map((e) => `<li class="${esc(e.type)}"><span class="t">${new Date(e.createdAt).toLocaleTimeString()}</span>${esc(e.message.replace(/ #\w+/g, ''))}</li>`).join('');

  return `<div class="proposal ${p.canVote ? 'needs' : ''}">
    <div class="p-head">
      <div>
        <div class="p-title">${badge(p.type)}<span class="p-amount">$${fmt(p.amount)}</span>${badge(p.state === 'PENDING' ? 'PENDING_VOTE' : p.state)}</div>
        <div class="p-meta">${esc(p.client.name)} · ${esc(p.referenceId)} · opened ${when(p.createdAt)}</div>
      </div>
      <div class="p-right">
        ${p.state === 'PENDING' ? `<div>Window closes in ${countdown(p.window.expiresAt)}</div>` : ''}
        ${p.window.bankDelayFlagged ? `<div class="muted">Bank delay flagged · extended ${p.window.extensionCount}/${p.window.maxExtensions}</div>` : ''}
      </div>
    </div>
    <div class="p-grid">
      <div class="evidence"><h4>Evidence to verify</h4><dl class="kv">${evidenceRows}</dl>
        ${docs ? `<div class="docs">${docs}</div>` : '<div class="muted small-inline" style="margin-top:8px">No supporting documents attached.</div>'}</div>
      <div class="votes"><h4>Votes</h4><div class="tally">${voteBar({ ...p.votes, votesFor: p.votes.for, votesAgainst: p.votes.against })} ${p.votes.for} of ${p.votes.quorumRequired} approvals · ${p.votes.against} against</div><div class="vote-list">${votes}</div></div>
    </div>
    ${actions}
    <details class="timeline"><summary>Timeline · ${p.timeline.length} events</summary><ol>${timeline}</ol></details>
  </div>`;
}

function renderDaoList() {
  const list = $('#dao-list');
  if (!daoOn()) { setHTML(list, '<div class="empty-card">DAO verification is not enabled on this server.</div>'); return; }
  if (!state.members.length) { setHTML(list, '<div class="empty-card">Add DAO members to start verifying.<br /><br /><button class="btn primary" data-action="add-members">Add demo DAO members</button></div>'); return; }
  const f = state.daoFilter;
  const items = live.proposals
    .filter((p) => (f === 'MINE' ? p.canVote : f === 'PENDING' ? p.state === 'PENDING' : true))
    .filter((p) => !state.partnerFilter || p.client.id === state.partnerFilter);
  setHTML(list, items.length
    ? items.map(proposalCard).join('')
    : `<div class="empty-card">${f === 'MINE' ? `Nothing needs ${esc(memberName(activeMember()?.name) || 'your')} vote right now.` : 'No verification requests in this view.'}</div>`);
}

function renderPartners(ps) {
  const stat = (arr) => `${arr.length} · $${fmt(arr.reduce((a, p) => a + Number(p.amount || 0), 0))}`;
  const rows = ps.map((x) => {
    const dep = x.proposals.filter((p) => p.type === 'DEPOSIT');
    const wd = x.proposals.filter((p) => p.type === 'WITHDRAWAL');
    const open = x.proposals.filter((p) => p.state === 'PENDING').length;
    const w = x.wallets.find((y) => y.status === 'ACTIVE') || x.wallets[0];
    return `<tr class="${live.selectedPartner === x.id ? 'sel' : ''}">
      <td><strong>${esc(x.profile?.company || x.name)}</strong>${x.profile?.country ? `<div class="muted small-inline">${esc(x.profile.country)}</div>` : ''}</td>
      <td>${badge(x.status)}</td>
      <td>${w ? `<span class="mono" title="${esc(w.address)}">${short(w.address)}</span><div>${walletBadge(w)}</div>` : '<span class="muted">—</span>'}${x.wallets.length > 1 ? `<div class="muted small-inline">+${x.wallets.length - 1} more</div>` : ''}</td>
      <td>${w ? kycBadge(w.address) : '—'}</td>
      <td>${stat(dep)}</td>
      <td>${stat(wd)}</td>
      <td>${open ? badge('PENDING_VOTE', `${open} OPEN`) : '<span class="muted">—</span>'}</td>
      <td><button class="btn sm" data-action="partner-view" data-id="${esc(x.id)}">${live.selectedPartner === x.id ? 'Hide' : 'View'}</button></td>
    </tr>`;
  });
  setHTML($('#tbl-partners'), !activeMember()
    ? '<tr><td class="empty" colspan="8">Select a DAO member to load partners.</td></tr>'
    : rows.join('') || '<tr><td class="empty" colspan="8">No partners yet.</td></tr>');

  const sel = ps.find((x) => x.id === live.selectedPartner);
  if (!sel) { setHTML($('#partner-detail'), ''); return; }
  const hist = [...sel.proposals].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((p) => `<tr>
      <td>${badge(p.type)}</td><td><strong>${esc(p.referenceId)}</strong></td><td>$${fmt(p.amount)}</td>
      <td>${badge(p.state === 'PENDING' ? 'PENDING_VOTE' : p.state)}</td>
      <td>${p.votes.for}/${p.votes.quorumRequired} · ${p.votes.against} against</td>
      <td>${txLink(p.outcome.executeTxHash, p.type === 'DEPOSIT' ? 'mint' : 'burn')}${txLink(p.outcome.lockTxHash, 'lock')}${txLink(p.outcome.releaseTxHash, 'release')}</td>
      <td class="muted">${when(p.createdAt)}</td></tr>`).join('');
  setHTML($('#partner-detail'), `<div class="card">
      <h3>${esc(sel.profile?.company || sel.name)} — wallets</h3>
      <div class="member-list">${sel.wallets.map((w) => `<div class="m"><span>${esc(w.label)}<div class="addr">${esc(w.address)}</div></span><span>${kycBadge(w.address)} ${walletBadge(w)}</span></div>`).join('') || '<div class="muted">No wallets.</div>'}</div>
    </div>
    <div class="card">
      <h3>${esc(sel.profile?.company || sel.name)} — settlement activity</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Type</th><th>Reference</th><th>Amount</th><th>State</th><th>Votes</th><th>On-chain</th><th>Opened</th></tr></thead>
        <tbody>${hist || '<tr><td class="empty" colspan="7">No DAO-verified activity yet.</td></tr>'}</tbody>
      </table></div>
    </div>`);
}

function renderSettings() {
  const m = activeMember();
  setHTML($('#settings-members'), state.members.length
    ? state.members.map((x) => `<div class="m"><span>${esc(x.name)} <span class="muted mono">${esc(x.id.slice(0, 8))}</span></span>
        <span>${m && x.id === m.id ? badge('ACTIVE', 'ACTING') : `<button class="btn sm" data-action="switch-member" data-id="${x.id}">Act as</button>`}</span></div>`).join('')
    : '<div class="muted">No DAO members yet.</div>');
  guarded('#form-settings', () => { $('#form-settings').baseUrl.value = state.baseUrl; });
  guarded('#form-kyc', () => {
    if ($('#form-kyc').validUntil.value) return;
    const d = new Date(Date.now() + 365 * 86400000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    $('#form-kyc').validUntil.value = d.toISOString().slice(0, 16);
  });
}

function tickCountdowns() {
  $$('[data-expires]').forEach((el) => {
    const s = Math.round((new Date(el.dataset.expires).getTime() - Date.now()) / 1000);
    if (s <= 0) { el.textContent = 'closing…'; el.classList.add('urgent'); return; }
    const mm = Math.floor(s / 60), sec = String(s % 60).padStart(2, '0');
    el.textContent = mm >= 60 ? `${Math.floor(mm / 60)}h ${mm % 60}m` : `${mm}:${sec}`;
    el.classList.toggle('urgent', s < 60);
  });
}

/* ── wiring ────────────────────────────────────────────────────────────── */
function showTab(name) {
  if (!signedIn()) name = 'signin';
  else if (name === 'signin') name = 'overview';
  $$('.nav-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
}
$$('.nav-btn[data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

document.addEventListener('input', (e) => { const k = e.target.dataset?.draft; if (k) drafts[k] = e.target.value; });
document.addEventListener('change', (e) => {
  const k = e.target.dataset?.draft; if (k) drafts[k] = e.target.value;
  if (e.target.id === 'dao-partner-filter') { state.partnerFilter = e.target.value; save(); renderDaoList(); tickCountdowns(); }
});

document.addEventListener('click', async (e) => {
  const go = e.target.closest('[data-goto]'); if (go) showTab(go.dataset.goto);
  const tog = e.target.closest('[data-toggle-secret]');
  if (tog) { const i = tog.closest('form')[tog.dataset.toggleSecret]; i.type = i.type === 'password' ? 'text' : 'password'; tog.textContent = i.type === 'password' ? 'Show' : 'Hide'; return; }
  const of = e.target.closest('[data-onb-filter]');
  if (of) { state.onbFilter = of.dataset.onbFilter; save(); renderOnboarding(); return; }
  const df = e.target.closest('[data-dao-filter]');
  if (df) { state.daoFilter = df.dataset.daoFilter; save(); render(); return; }
  const a = e.target.closest('[data-action]'); if (!a) return;
  const { action, id } = a.dataset;
  if (action === 'onb-approve') approveOnboarding(id);
  if (action === 'onb-reject') rejectOnboarding(id, 'reject');
  if (action === 'onb-revoke') rejectOnboarding(id, 'revoke');
  if (action === 'onb-kyc') retryKyc(id);
  if (action === 'onb-kyc-revoke') revokeKyc(id);
  if (action === 'wallet-approve') {
    const m = requireMember(); if (!m) return;
    withBusy(id, async () => { const r = await api('POST', `/dao/wallets/${id}/approve`, { dao: m.token, body: {} }); toast(`Wallet ${short(r.data.address)} whitelisted — KYC still required`, 'ok'); await loadWallets(); await loadKyc(true); });
  }
  if (action === 'vote-approve') castVote(id, 'APPROVE');
  if (action === 'vote-reject') castVote(id, 'REJECT');
  if (action === 'dao-extend') extendProposal(id);
  if (action === 'doc-view') { if (live.openDocs.has(id)) { live.openDocs.delete(id); render(); } else loadDocPreview(id); }
  if (action === 'add-members') addDemoMembers().catch((err) => toast(err.message, 'bad'));
  if (action === 'partner-view') { live.selectedPartner = live.selectedPartner === id ? null : id; render(); }
  if (action === 'switch-member') {
    state.activeMemberId = id; save();
    toast(`Now acting as ${memberName(activeMember().name)}`, 'info');
    refreshAll();
  }
});

$('#form-signin').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  try { await signIn(f.baseUrl.value.trim(), f.adminKey.value.trim()); f.adminKey.value = ''; checkHealth(); }
  catch (err) { toast(err.status === 401 ? 'Invalid KYC admin key' : err.message, 'bad'); }
});
$('#btn-signout').addEventListener('click', signOut);
$('#form-member').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await registerMember(e.target.name.value.trim()); e.target.reset(); await loadDaoConfig(); await refreshAll(); toast('DAO member registered', 'ok'); }
  catch (err) { toast(err.message, 'bad'); }
});
$('#btn-add-members').addEventListener('click', () => addDemoMembers().catch((err) => toast(err.message, 'bad')));
$('#btn-forget-members').addEventListener('click', async () => {
  if (!confirm('Deactivate and forget all DAO members registered in this browser?')) return;
  for (const m of state.members) { try { await api('POST', '/dao/members/me/deactivate', { dao: m.token }); } catch {} }
  state.members = []; state.activeMemberId = null; save();
  live.proposals = []; live.wallets = []; live.needsMyVote = 0;
  await loadDaoConfig(); render();
});
$('#form-settings').addEventListener('submit', (e) => {
  e.preventDefault(); state.baseUrl = e.target.baseUrl.value.trim().replace(/\/$/, ''); save(); checkHealth(); refreshAll(); toast('Settings saved', 'ok');
});

/* manual KYC */
$('#form-kyc').addEventListener('submit', async (e) => {
  e.preventDefault(); const f = e.target;
  const address = f.address.value.trim();
  const validUntil = Math.floor(new Date(f.validUntil.value).getTime() / 1000);
  try {
    const r = await api('POST', `/admin/partners/${encodeURIComponent(address)}/kyc`, { admin: true, body: { validUntil, claimsHash: f.claimsHash.value.trim() } });
    live.kyc[address.toLowerCase()] = { isVerified: true, validUntil: String(validUntil), claimsHash: f.claimsHash.value.trim(), at: Date.now() };
    $('#kyc-status').textContent = `Verified ${r.data.account}; transaction ${r.data.txHash}; valid until ${new Date(validUntil * 1000).toLocaleString()}.`;
    toast('Partner KYC attestation confirmed', 'ok'); render();
  } catch (err) { $('#kyc-status').textContent = err.message; toast(err.message, 'bad'); }
});
$('#btn-kyc-status').addEventListener('click', async () => {
  const address = $('#form-kyc').address.value.trim();
  try {
    const d = (await api('GET', `/admin/partners/${encodeURIComponent(address)}/kyc`, { admin: true })).data;
    const exp = d.validUntil === '0' ? 'not set' : new Date(Number(d.validUntil) * 1000).toLocaleString();
    $('#kyc-status').textContent = `Verified: ${d.isVerified ? 'yes' : 'no'}; valid until: ${exp}; claims hash: ${d.claimsHash}.`;
  } catch (err) { $('#kyc-status').textContent = err.message; toast(err.message, 'bad'); }
});
$('#btn-kyc-revoke').addEventListener('click', async () => {
  const address = $('#form-kyc').address.value.trim();
  if (!address || !confirm(`Revoke KYC for ${address}?`)) return;
  try {
    const r = await api('DELETE', `/admin/partners/${encodeURIComponent(address)}/kyc`, { admin: true });
    live.kyc[address.toLowerCase()] = { isVerified: false, validUntil: '0', at: Date.now() };
    $('#kyc-status').textContent = `KYC revoked for ${r.data.account}; transaction ${r.data.txHash}.`;
    toast('Partner KYC revoked', 'ok'); render();
  } catch (err) { $('#kyc-status').textContent = err.message; toast(err.message, 'bad'); }
});

/* boot */
render();
showTab(signedIn() ? 'overview' : 'signin');
checkHealth().then(refreshAll);
setInterval(refreshAll, REFRESH_MS);
setInterval(tickCountdowns, 1000);
setInterval(loadDaoConfig, 15000);
