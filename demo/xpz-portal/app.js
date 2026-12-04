/* ─────────────────────────────────────────────────────────────────────────
 * Partner Portal (demo integrator, e.g. XPZ Corp)
 *
 * Partner-facing only. DAO verification, wallet whitelisting and KYC live in the
 * separate Settlement Layer (DOA/Admin) module at /admin/.
 *
 *   Signed out:  apply (POST /clients/register → one-time API key) or sign in
 *                with an existing partner API key.
 *   Signed in:   onboarding status (wallet whitelist + on-chain KYC), then once
 *                approved the partner's own dashboard and operations.
 *
 * Isolation: the API scopes every call to the API key's client. Locally, each
 * partner's books are stored under its own client ID, so a different partner
 * signing in on the same browser never sees them.
 *
 * Settle:     POST /deposits (+ bank proof) -> POST /mint (held) -> DAO votes
 * Withdraw:   POST /withdrawals (funds locked) -> POST /withdrawals/{id}/payout-proof -> DAO votes
 * ───────────────────────────────────────────────────────────────────────── */

const CONFIG_KEY = 'xpz_portal_config_v3';
const SESSION_KEY = 'xpz_partner_session_v1';
const DATA_PREFIX = 'xpz_partner_data_v1:';
const LEGACY_KEY = 'xpz_portal_state_v2';
// Demo stand-in for an onboarding API: application details the admin module reads
// (same origin). The API itself only stores the company name and wallet.
const REGISTRY_KEY = 'vg_settlement_onboarding_v1';

const SCOPES = ['MINT', 'TRANSFER', 'WITHDRAW', 'WITHDRAW_STATUS', 'TRANSACTION_READ'];
const REFRESH_MS = 3000;
const ACTIVE_WD = ['LOCK_PENDING', 'LOCKED', 'PAYOUT_SUBMITTED', 'BURN_PENDING', 'RELEASE_PENDING', 'REQUESTED'];
const DEFAULT_BASE = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? 'http://localhost:3000/api/v1'
  : 'https://settlement.vittagems.com/api/v1';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ── storage ───────────────────────────────────────────────────────────── */
const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

const emptyData = () => ({ invoices: [], payouts: [], withdrawals: [], log: [] });

function loadState() {
  const cfg = read(CONFIG_KEY) || {};
  let session = read(SESSION_KEY);

  // One-time migration from the single-tenant portal: its API key becomes a session.
  const legacy = read(LEGACY_KEY);
  if (!session && legacy?.config?.apiKey && legacy.config.clientId) {
    session = { apiKey: legacy.config.apiKey, clientId: legacy.config.clientId, company: legacy.config.company, wallet: legacy.config.wallet };
    write(SESSION_KEY, session);
    write(DATA_PREFIX + session.clientId, { invoices: legacy.invoices || [], payouts: legacy.payouts || [], withdrawals: legacy.withdrawals || [], log: legacy.log || [] });
    if (!cfg.baseUrl && legacy.config.baseUrl) cfg.baseUrl = legacy.config.baseUrl;
  }
  if (legacy) localStorage.removeItem(LEGACY_KEY);

  const data = session ? { ...emptyData(), ...(read(DATA_PREFIX + session.clientId) || {}) } : emptyData();
  return {
    config: { baseUrl: cfg.baseUrl || DEFAULT_BASE, apiKey: '', wallet: '', clientId: '', company: '', ...(session || {}) },
    ...data,
  };
}
let state = loadState();

function save() {
  write(CONFIG_KEY, { baseUrl: state.config.baseUrl });
  if (!signedIn()) return;
  const { apiKey, clientId, company, wallet } = state.config;
  write(SESSION_KEY, { apiKey, clientId, company, wallet });
  write(DATA_PREFIX + clientId, { invoices: state.invoices, payouts: state.payouts, withdrawals: state.withdrawals, log: state.log });
}

// Not persisted: server-derived and per-session.
const live = {
  daoConfig: null, wallets: [], walletsLoaded: false,
  kyc: null, kycError: null, profile: null, client: null,
  ethAccount: null,
};
const drafts = {};
const pendingDocs = {};               // File objects waiting to be uploaded, by invoice id

/* ── helpers ───────────────────────────────────────────────────────────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const now = () => new Date().toISOString();
const short = (h) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : '—');
const fmt = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (iso) => new Date(iso).toLocaleTimeString();
const isAddr = (a) => /^0x[a-fA-F0-9]{40}$/.test(a || '');
function randomAddress() {
  const b = new Uint8Array(20); crypto.getRandomValues(b);
  return '0x' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function randomUtr(bank = 'ICIC') { return `UTR-${bank}-${Math.floor(100000 + Math.random() * 899999)}`; }
function toast(msg, kind = 'info') {
  const el = document.createElement('div'); el.className = `toast ${kind}`; el.textContent = msg;
  $('#toasts').appendChild(el); setTimeout(() => el.remove(), 6000);
}
const signedIn = () => !!state.config.apiKey && !!state.config.clientId;
const connected = () => signedIn() && !!state.config.wallet;
const daoOn = () => !!live.daoConfig?.enabled;
const invoiceByRef = (ref) => state.invoices.find((i) => i.ref === ref);
const myWallet = () => live.wallets.find((w) => w.address?.toLowerCase() === state.config.wallet?.toLowerCase()) || null;
const myKyc = () => live.kyc?.wallets?.find((w) => w.address?.toLowerCase() === state.config.wallet?.toLowerCase()) || null;

/* ── onboarding status ─────────────────────────────────────────────────── */
/**
 * Where this partner is in onboarding. Operations unlock only at APPROVED.
 * The API enforces the same rules (whitelist + KYC), so this gate is UX, not security.
 */
function onboardingStatus() {
  if (!signedIn()) return 'SIGNED_OUT';
  if (!live.walletsLoaded) return 'CHECKING';
  const w = myWallet();
  if (!w) return 'NO_WALLET';
  if (w.status === 'PENDING') return 'IN_REVIEW';
  if (w.status === 'REJECTED') return 'REJECTED';
  if (w.status === 'REVOKED') return 'REVOKED';
  if (w.status !== 'ACTIVE') return 'IN_REVIEW';
  if (live.kycError) return 'APPROVED';           // cannot confirm; the API still enforces KYC
  if (!live.kyc) return 'CHECKING';
  if (!live.kyc.enforced) return 'APPROVED';
  return myKyc()?.isVerified ? 'APPROVED' : 'KYC_PENDING';
}
const approved = () => onboardingStatus() === 'APPROVED';

function readRegistry() { return read(REGISTRY_KEY) || {}; }
function saveProfile(address, profile) {
  const reg = readRegistry();
  reg[address.toLowerCase()] = { ...(reg[address.toLowerCase()] || {}), ...profile, address };
  write(REGISTRY_KEY, reg);
}

/* ── API client ────────────────────────────────────────────────────────── */
async function api(method, path, { body, idem, auth = true, apiKey, quiet = false } = {}) {
  const url = state.config.baseUrl.replace(/\/$/, '') + path;
  const headers = { 'Content-Type': 'application/json' };
  const key = apiKey || (auth ? state.config.apiKey : '');
  if (key) headers.Authorization = `Bearer ${key}`;
  if (idem) headers['Idempotency-Key'] = idem;
  const t0 = performance.now();
  let res, json;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    json = await res.json().catch(() => ({}));
  } catch (e) {
    if (!quiet) logEntry({ method, path, status: 'NET', ms: performance.now() - t0, req: body, res: { error: e.message } });
    throw new Error(`Network error — is the Settlement API running at ${state.config.baseUrl}?`);
  }
  if (!quiet) logEntry({ method, path, status: res.status, ms: performance.now() - t0, req: body, res: json, idem });
  if (!res.ok) {
    const err = new Error(json?.error?.message || json?.message || `HTTP ${res.status}`);
    err.status = res.status; err.code = json?.error?.code; throw err;
  }
  return json;
}
function logEntry(e) {
  if (!signedIn()) return;                  // the log belongs to a partner
  // Never keep the one-time API key in the request log.
  const res = e.res?.data?.apiKey ? { ...e.res, data: { ...e.res.data, apiKey: '••• (shown once)' } } : e.res;
  state.log.unshift({ ...e, res, at: now() });
  state.log = state.log.slice(0, 300);
  save(); renderLog();
}

/**
 * Upload a proof document. The file goes up as the raw request body with its own
 * Content-Type, which is what the API expects - no multipart, no base64.
 */
async function uploadDoc(path, file) {
  const url = state.config.baseUrl.replace(/\/$/, '') + path;
  const t0 = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': file.name,
      Authorization: `Bearer ${state.config.apiKey}`,
    },
    body: file,
  });
  const json = await res.json().catch(() => ({}));
  logEntry({ method: 'POST', path, status: res.status, ms: performance.now() - t0, req: { file: file.name, type: file.type, bytes: file.size }, res: json });
  if (!res.ok) throw new Error(json?.error?.message || `Upload failed (HTTP ${res.status})`);
  return json.data;
}

/* ── connection ────────────────────────────────────────────────────────── */
async function checkHealth() {
  const conn = $('#conn'), txt = $('#conn-text');
  conn.className = 'conn';
  try {
    const origin = new URL(state.config.baseUrl).origin;
    const j = await (await fetch(`${origin}/health`)).json();
    if (j.status !== 'ok') throw new Error('bad health');
    conn.classList.add(signedIn() ? 'ok' : 'warn');
    txt.textContent = signedIn() ? 'API online · signed in' : 'API online · signed out';
  } catch {
    conn.classList.add('bad'); txt.textContent = 'API unreachable';
  }
  await loadDaoConfig();
}

async function loadDaoConfig() {
  const el = $('#dao-mode'), txt = $('#dao-mode-text');
  el.className = 'conn';
  try {
    live.daoConfig = (await api('GET', '/dao/config', { auth: false, quiet: true })).data;
    if (live.daoConfig.enabled) {
      el.classList.add(live.daoConfig.quorumReachable ? 'ok' : 'warn');
      txt.textContent = `DAO verification on · quorum ${live.daoConfig.quorum}`;
    } else {
      el.classList.add('warn'); txt.textContent = 'DAO verification off';
    }
  } catch {
    live.daoConfig = null; el.classList.add('bad'); txt.textContent = 'DAO status unknown';
  }
}

async function loadWallets() {
  if (!signedIn()) { live.wallets = []; live.walletsLoaded = false; return; }
  try {
    live.wallets = (await api('GET', '/wallets', { quiet: true })).data;
    live.walletsLoaded = true;
  } catch (e) {
    if (e.status === 401) { toast('Your API key is no longer valid. Please sign in again.', 'bad'); logout(); }
  }
}

async function loadKyc() {
  if (!signedIn()) { live.kyc = null; return; }
  try { live.kyc = (await api('GET', '/client/kyc-status', { quiet: true })).data; live.kycError = null; }
  catch (e) { live.kycError = e.status === 404 ? 'This API version does not report KYC status.' : e.message; }
}

/* ── session ───────────────────────────────────────────────────────────── */
/** Validate an API key, then switch the portal to that partner's own workspace. */
async function login(apiKey) {
  const r = await api('GET', '/client', { apiKey, quiet: true });
  const client = r.data;
  const wallet = client.BlockchainAccounts?.find((a) => a.isActive !== false)?.address || '';
  state = {
    config: { baseUrl: state.config.baseUrl, apiKey, clientId: client.id, company: client.name, wallet },
    ...emptyData(), ...(read(DATA_PREFIX + client.id) || {}),
  };
  live.client = client; live.wallets = []; live.walletsLoaded = false; live.kyc = null; live.kycError = null;
  save();
  await Promise.all([loadWallets(), loadKyc()]);
  render(); checkHealth();
  showTab(approved() ? 'dashboard' : 'onboarding');
  toast(`Signed in as ${client.name}`, 'ok');
}

function logout() {
  save();
  localStorage.removeItem(SESSION_KEY);
  state = { config: { baseUrl: state.config.baseUrl, apiKey: '', wallet: '', clientId: '', company: '' }, ...emptyData() };
  live.wallets = []; live.walletsLoaded = false; live.kyc = null; live.kycError = null; live.client = null; live.ethAccount = null;
  for (const k of Object.keys(drafts)) delete drafts[k];
  for (const k of Object.keys(pendingDocs)) delete pendingDocs[k];
  render(); checkHealth(); showTab('auth');
}

async function apply(f) {
  const wallet = f.wallet.value.trim();
  if (!isAddr(wallet)) throw new Error('Enter a valid 0x settlement wallet address');
  const company = f.company.value.trim();
  const r = await api('POST', '/clients/register', { auth: false, body: { name: company, permissions: SCOPES, blockchainAddress: wallet } });
  saveProfile(wallet, {
    clientId: r.data.clientId,
    company,
    registrationNo: f.registrationNo.value.trim(),
    country: f.country.value.trim(),
    businessType: f.businessType.value,
    contactName: f.contactName.value.trim(),
    contactEmail: f.contactEmail.value.trim(),
    monthlyVolume: f.monthlyVolume.value || null,
    corridors: f.corridors.value.trim(),
    walletLabel: f.walletLabel.value.trim() || `${company} settlement wallet`,
    submittedAt: now(),
  });
  $('#new-key').value = r.data.apiKey;
  $('#chk-saved-key').checked = false;
  $('#btn-continue').disabled = true;
  $('#new-key-card').classList.remove('hidden');
  $('#auth-grid').classList.add('hidden');
  f.reset();
  toast(`Application for ${company} submitted for review`, 'ok');
}

async function connectEthWallet() {
  if (!window.ethereum) { toast('No browser wallet found (e.g. MetaMask). Your registered wallet still works for settlement.', 'warn'); return null; }
  try {
    const [acct] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    live.ethAccount = acct || null;
    return acct;
  } catch (e) { toast(e.message || 'Wallet connection refused', 'bad'); return null; }
}

/* ── customer payments → settlement ────────────────────────────────────── */
function recordPayment({ customer, invoice, amount, currency, corridor, utr, payer }) {
  if (invoiceByRef(invoice)) { toast(`Invoice ${invoice} already exists`, 'warn'); return; }
  state.invoices.unshift({ id: uid('inv'), ref: invoice, customer, amount: String(amount), currency, corridor: corridor || 'IN-IN', utr, payer, status: 'RECORDED', createdAt: now() });
  save(); render(); toast(`Recorded ${invoice} — $${fmt(amount)} from ${customer}`, 'ok');
}

function applyMintStatus(inv, d) {
  const before = inv.status;
  inv.verification = d.verification || null;
  if (d.status === 'AWAITING_APPROVAL') inv.status = 'AWAITING_DAO';
  else if (d.status === 'PENDING' || d.status === 'SUBMITTED') inv.status = 'MINTING';
  else if (d.status === 'CONFIRMED') { inv.status = 'SETTLED'; inv.txHash = d.blockchainTxHash; inv.error = null; }
  else if (d.status === 'FAILED') {
    const vs = d.verification?.state;
    inv.status = vs === 'REJECTED' || vs === 'EXPIRED' ? 'REJECTED' : 'FAILED';
    inv.error = d.verification?.resolutionMessage || d.failureReason;
  }
  if (before !== inv.status) {
    if (inv.status === 'SETTLED') toast(`${inv.ref} minted on-chain${daoOn() ? ' after DAO approval' : ''}`, 'ok');
    if (inv.status === 'MINTING' && before === 'AWAITING_DAO') toast(`DAO approved ${inv.ref} — minting on-chain`, 'ok');
    if (inv.status === 'REJECTED') toast(`${inv.ref}: ${inv.error}`, 'bad');
  }
}

async function settleInvoice(id) {
  const inv = state.invoices.find((i) => i.id === id); if (!inv) return;
  if (!approved()) { toast('Your onboarding must be approved before you can settle', 'warn'); return; }
  inv.status = 'SUBMITTING'; inv.error = null; save(); render();
  try {
    let depositRes = null;
    try {
      depositRes = await api('POST', '/deposits', {
        body: {
          amount: inv.amount, currency: inv.currency, referenceId: inv.ref,
          proof: { bankReference: inv.utr, payerName: inv.customer, notes: inv.payer || undefined },
        },
      });
    } catch (e) { if (e.status !== 409) throw e; }
    // The deposit now exists, so any attached evidence can be stored against it.
    const dep = depositRes?.data;
    if (dep?.depositId) inv.depositId = dep.depositId;
    if (inv.depositId && pendingDocs[inv.id]) {
      try {
        const doc = await uploadDoc(`/deposits/${inv.depositId}/documents`, pendingDocs[inv.id]);
        inv.docs = [...(inv.docs || []), doc.filename];
        delete pendingDocs[inv.id];
      } catch (e) { toast(`Proof upload failed: ${e.message}`, 'warn'); }
    }

    const m = await api('POST', '/mint', {
      idem: uid(`partner-mint-${inv.ref}`),
      body: { amount: inv.amount, referenceId: inv.ref, toAddress: state.config.wallet, corridor: inv.corridor },
    });
    inv.txId = m.data.transactionId || m.data.id;
    applyMintStatus(inv, m.data);
    if (inv.status === 'AWAITING_DAO') toast(`${inv.ref} sent to the DAO for verification`, 'info');
  } catch (e) { inv.status = 'FAILED'; inv.error = e.message; toast(e.message, 'bad'); }
  save(); render();
}

/** Attach a document to an existing deposit or withdrawal. */
async function attachDoc(kind, id, file, localId) {
  if (!file) return;
  try {
    const doc = await uploadDoc(`/${kind}/${id}/documents`, file);
    const target = kind === 'deposits'
      ? state.invoices.find((i) => i.id === localId)
      : state.withdrawals.find((w) => w.id === localId);
    if (target) target.docs = [...(target.docs || []), doc.filename];
    toast(`Attached ${doc.filename} for the DAO to review`, 'ok');
    save(); render();
  } catch (e) { toast(e.message, 'bad'); }
}

/* ── partner payouts (direct transfer) ─────────────────────────────────── */
async function createPayout(ref, toAddress) {
  const inv = invoiceByRef(ref); if (!inv) return;
  if (toAddress.toLowerCase() === state.config.wallet.toLowerCase()) { toast('Choose another partner’s wallet, not your own', 'warn'); return; }
  const p = { id: uid('po'), ref, toAddress, amount: inv.amount, status: 'SUBMITTING', createdAt: now() };
  state.payouts.unshift(p); inv.status = 'PAYING_OUT'; save(); render();
  const owner = state.config.clientId;
  try {
    const r = await api('POST', '/transfers', { idem: uid(`partner-xfer-${ref}`), body: { amount: inv.amount, fromAddress: state.config.wallet, toAddress, referenceId: ref } });
    p.txId = r.data.transactionId || r.data.id; p.status = 'PENDING'; save(); render();
    for (let i = 0; i < 40; i++) {
      if (state.config.clientId !== owner) return;     // partner signed out mid-poll
      const d = (await api('GET', `/transfers/${p.txId}`, { quiet: true })).data;
      if (d.status === 'CONFIRMED') { p.status = 'CONFIRMED'; p.txHash = d.blockchainTxHash; inv.status = 'TRANSFERRED'; toast(`Payout for ${ref} confirmed`, 'ok'); break; }
      if (d.status === 'FAILED') { p.status = 'FAILED'; p.error = d.failureReason; inv.status = 'SETTLED'; toast(`Payout for ${ref} failed`, 'bad'); break; }
      await sleep(REFRESH_MS);
    }
  } catch (e) { p.status = 'FAILED'; p.error = e.message; inv.status = 'SETTLED'; toast(e.message, 'bad'); }
  if (state.config.clientId === owner) { save(); render(); }
}

/* ── withdrawals (lock → payout proof → DAO → burn | release) ──────────── */
function applyWithdrawalStatus(w, d) {
  const before = w.status;
  w.status = d.status;
  w.verification = d.verification || null;
  w.lockTxHash = d.lockTxHash ?? w.lockTxHash;
  w.releaseTxHash = d.releaseTxHash ?? w.releaseTxHash;
  w.releaseTxStatus = d.releaseTransactionStatus ?? w.releaseTxStatus;
  w.fundsReleased = d.fundsReleased ?? w.fundsReleased;
  if (d.status === 'SETTLED') w.burnTxHash = d.blockchainTxHash;
  w.message = d.message ?? w.message;
  w.error = d.failureReason || null;

  const inv = invoiceByRef(w.ref);
  if (inv) {
    if (ACTIVE_WD.includes(d.status)) inv.status = 'WITHDRAWING';
    if (d.status === 'SETTLED') inv.status = 'CLOSED';
    if (d.status === 'RELEASED' || d.status === 'FAILED') inv.status = 'SETTLED';
  }

  if (before !== w.status) {
    const msgs = {
      LOCKED: [`Funds for ${w.ref} are locked on-chain. Pay the customer, then submit the payout reference.`, 'info'],
      BURN_PENDING: [`DAO verified the payout for ${w.ref} — burning the locked funds`, 'ok'],
      SETTLED: [`Withdrawal for ${w.ref} complete: locked funds burned on-chain`, 'ok'],
      RELEASE_PENDING: [w.message || `Withdrawal for ${w.ref} was not verified — releasing funds`, 'warn'],
      RELEASED: [w.message || `Withdrawal for ${w.ref} not finished — funds released back`, w.error ? 'bad' : 'warn'],
      FAILED: [w.error || `Withdrawal for ${w.ref} failed`, 'bad'],
    };
    if (msgs[w.status]) toast(...msgs[w.status]);
  }
}

async function requestWithdrawal(ref, bank, windowMinutes) {
  const inv = invoiceByRef(ref); if (!inv) return;
  const w = { id: null, ref, amount: inv.amount, bank, status: 'REQUESTING', createdAt: now() };
  state.withdrawals.unshift(w); inv.status = 'WITHDRAWING'; save(); render();
  try {
    const body = { amount: inv.amount, bankDetails: bank, fromAddress: state.config.wallet, referenceId: ref };
    if (windowMinutes) body.windowMinutes = Number(windowMinutes);
    const r = await api('POST', '/withdrawals', { idem: uid(`partner-wd-${ref}`), body });
    w.id = r.data.withdrawalId;
    applyWithdrawalStatus(w, r.data);
    toast(daoOn() ? `Withdrawal requested for ${ref}. Locking funds on-chain…` : `Withdrawal requested for ${ref}.`, 'ok');
  } catch (e) { w.status = 'FAILED'; w.error = e.message; inv.status = 'SETTLED'; toast(e.message, 'bad'); }
  save(); render();
}

async function submitPayoutProof(wid) {
  const w = state.withdrawals.find((x) => x.id === wid); if (!w) return;
  const ref = (drafts[`payout:${wid}`] || '').trim();
  if (!ref) { toast('Enter the bank reference (UTR) of the payout you sent', 'warn'); return; }
  try {
    const r = await api('POST', `/withdrawals/${wid}/payout-proof`, { body: { payoutReference: ref, notes: `Paid to ${w.bank?.holder || 'customer'}` } });
    delete drafts[`payout:${wid}`];
    applyWithdrawalStatus(w, r.data);
    if (pendingDocs[wid]) {
      try {
        const doc = await uploadDoc(`/withdrawals/${wid}/documents`, pendingDocs[wid]);
        w.docs = [...(w.docs || []), doc.filename];
        delete pendingDocs[wid];
      } catch (e) { toast(`Receipt upload failed: ${e.message}`, 'warn'); }
    }
    toast(`Payout reference submitted for ${w.ref}. The DAO can now verify it.`, 'ok');
  } catch (e) { toast(e.message, 'bad'); }
  save(); render();
}

async function extendWithdrawal(wid) {
  const w = state.withdrawals.find((x) => x.id === wid); if (!w) return;
  try {
    const r = await api('POST', `/withdrawals/${wid}/extend`, { body: { reason: 'Bank payout still processing' } });
    applyWithdrawalStatus(w, r.data);
    const v = r.data.verification;
    toast(`Bank delay flagged: window extended (${v.extensionCount}/${v.maxExtensions})`, 'ok');
  } catch (e) { toast(e.message, 'bad'); }
  save(); render();
}

async function confirmFiatSentDirect(wid) {
  // Only used when the server runs without DAO verification.
  const w = state.withdrawals.find((x) => x.id === wid); if (!w) return;
  try {
    await api('POST', `/withdrawals/${w.id}/approve`, { auth: false });
    toast(`Closing ${w.ref} on-chain…`, 'info');
  } catch (e) { toast(e.message, 'bad'); }
}

/* ── background refresh ────────────────────────────────────────────────── */
async function refreshClientSide() {
  if (!approved()) return;
  for (const inv of state.invoices.filter((i) => i.txId && ['AWAITING_DAO', 'MINTING'].includes(i.status))) {
    try { applyMintStatus(inv, (await api('GET', `/mint/${inv.txId}`, { quiet: true })).data); } catch {}
  }
  for (const w of state.withdrawals.filter((x) => x.id && ACTIVE_WD.includes(x.status))) {
    try { applyWithdrawalStatus(w, (await api('GET', `/withdrawals/${w.id}`, { quiet: true })).data); } catch {}
  }
  save();
}

let refreshing = false;
let lastKyc = 0;
async function refreshAll() {
  if (refreshing || !signedIn()) return;
  refreshing = true;
  const owner = state.config.clientId;
  try {
    const before = onboardingStatus();
    await loadWallets();
    // KYC is an on-chain read; poll it less often once it is settled.
    if (onboardingStatus() !== 'APPROVED' || Date.now() - lastKyc > 30000) { await loadKyc(); lastKyc = Date.now(); }
    if (state.config.clientId !== owner) return;
    const after = onboardingStatus();
    if (before !== after && before !== 'CHECKING') announceStatus(after);
    await refreshClientSide();
    render();
  } finally { refreshing = false; }
}

function announceStatus(s) {
  const msgs = {
    APPROVED: ['🎉 Onboarding approved — settlement operations are now enabled', 'ok'],
    KYC_PENDING: ['Your wallet is whitelisted. Waiting for KYC verification.', 'info'],
    REJECTED: ['Your onboarding application was rejected. See Onboarding status.', 'bad'],
    REVOKED: ['Your settlement wallet was revoked. Operations are disabled.', 'bad'],
  };
  if (msgs[s]) toast(...msgs[s]);
}

/* ── rendering ─────────────────────────────────────────────────────────── */
const SPIN = ['SUBMITTING', 'MINTING', 'LOCK_PENDING', 'BURN_PENDING', 'RELEASE_PENDING', 'REQUESTING', 'PAYING_OUT', 'PENDING'];
const LABEL = {
  AWAITING_DAO: 'AWAITING DAO', PAYOUT_SUBMITTED: 'AWAITING DAO', LOCK_PENDING: 'LOCKING', BURN_PENDING: 'BURNING',
  RELEASE_PENDING: 'RELEASING', PAYING_OUT: 'PAYING OUT',
};
const badge = (s, label) => `<span class="badge ${esc(s)}">${SPIN.includes(s) ? '<span class="spin"></span>' : ''}${esc(label || LABEL[s] || s)}</span>`;
const txLink = (h, label) => (h ? `<span class="txrow" title="${esc(h)}">${label ? `<b>${esc(label)}</b> ` : ''}${short(h)}</span>` : '');
const sum = (arr) => arr.reduce((a, x) => a + Number(x.amount || 0), 0);
const countdown = (iso) => (iso ? `<span class="countdown" data-expires="${esc(iso)}">…</span>` : '');
function voteBar(v) {
  if (!v) return '';
  const q = v.quorumRequired || live.daoConfig?.quorum || 2;
  const cells = [];
  for (let i = 0; i < q; i++) cells.push(`<i class="${i < v.votesFor ? 'for' : ''}"></i>`);
  if (v.votesAgainst) for (let i = 0; i < v.votesAgainst; i++) cells.push('<i class="against"></i>');
  return `<span class="votebar">${cells.join('')}</span>`;
}

/**
 * Replace a region's markup only when it actually changed. Re-writing identical
 * HTML every refresh would swap out buttons under the cursor and swallow clicks.
 */
function setHTML(el, html) {
  if (!el || el.__html === html) return;
  el.__html = html;
  el.innerHTML = html;
}

/** Skip re-rendering a region while the user is typing in it. */
function guarded(sel, fn) {
  const el = $(sel), a = document.activeElement;
  if (el && a && el.contains(a) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName)) return;
  fn();
}

function render() {
  const inn = signedIn();
  $('#brand-name').textContent = inn ? state.config.company : 'Partner Portal';
  $('#brand-logo').textContent = (inn ? state.config.company : 'P').trim().charAt(0).toUpperCase() || 'P';
  $('#nav-guest').classList.toggle('hidden', inn);
  $('#nav-partner').classList.toggle('hidden', !inn);
  $('#who').classList.toggle('hidden', !inn);
  if (inn) {
    $('#who-name').textContent = state.config.company;
    $('#who-wallet').textContent = short(state.config.wallet);
  }
  renderNavLocks();
  guarded('#form-base', () => { $('#form-base').baseUrl.value = state.config.baseUrl; });
  if (!inn) return;

  renderOnboarding();
  renderWalletBanner(); renderWalletCard();
  renderStats(); renderActivity();
  guarded('#tab-payments', renderInvoices);
  renderPayouts();
  guarded('#tab-withdrawals', renderWithdrawals);
  renderAccount(); renderLog();
  tickCountdowns();
}

function renderNavLocks() {
  const ok = approved();
  $$('.nav-btn.ops').forEach((b) => {
    b.classList.toggle('locked', !ok);
    b.title = ok ? '' : 'Unlocks once your onboarding is approved';
  });
  const s = onboardingStatus();
  const pill = $('#onb-pill');
  const map = { IN_REVIEW: ['review', ''], KYC_PENDING: ['KYC', ''], REJECTED: ['!', 'alert'], REVOKED: ['!', 'alert'], NO_WALLET: ['!', 'alert'] };
  const m = map[s];
  pill.classList.toggle('hidden', !m);
  pill.classList.toggle('alert', m?.[1] === 'alert');
  if (m) pill.textContent = m[0];
  // Leaving an operations tab that just got locked (e.g. wallet revoked).
  const active = $('.tab.active')?.id?.replace('tab-', '');
  if (inn() && !ok && ['dashboard', 'payments', 'payouts', 'withdrawals'].includes(active) && s !== 'CHECKING') showTab('onboarding');
}
const inn = () => signedIn();

const STEP = (state, title, detail) => `<li class="st ${state}"><span class="step">${state === 'done' ? '✓' : state === 'bad' ? '✕' : state === 'now' ? '…' : '·'}</span><div><strong>${title}</strong><div class="muted">${detail}</div></div></li>`;

function renderOnboarding() {
  const s = onboardingStatus();
  const w = myWallet();
  const k = myKyc();
  const kycEnforced = live.kyc?.enforced !== false;

  const walletStep = !w
    ? STEP(s === 'CHECKING' ? 'now' : 'bad', 'DAO wallet whitelisting', s === 'CHECKING' ? 'Checking…' : 'Your wallet is not registered for whitelisting.')
    : w.status === 'ACTIVE'
      ? STEP('done', 'DAO wallet whitelisting', `Whitelisted${w.decidedBy ? ` by ${esc(w.decidedBy.replace(/ #\w+$/, ''))}` : ''}${w.decidedAt ? ` on ${new Date(w.decidedAt).toLocaleString()}` : ''}.`)
      : w.status === 'PENDING'
        ? STEP('now', 'DAO wallet whitelisting', 'Under review by a VittaGems DAO member.')
        : STEP('bad', 'DAO wallet whitelisting', `${esc(w.status)}${w.reason ? ` — ${esc(w.reason)}` : ''}`);

  let kycStep;
  if (live.kycError) kycStep = STEP('now', 'KYC verification', `Status unavailable: ${esc(live.kycError)}`);
  else if (!kycEnforced) kycStep = STEP('done', 'KYC verification', 'Not enforced on this server (mock blockchain mode).');
  else if (k?.isVerified) kycStep = STEP('done', 'KYC verification', `Verified on-chain until ${new Date(Number(k.validUntil) * 1000).toLocaleDateString()}.`);
  else if (w?.status === 'ACTIVE') kycStep = STEP('now', 'KYC verification', 'Waiting for a KYC administrator to attest your wallet on-chain.');
  else kycStep = STEP('todo', 'KYC verification', 'Starts after your wallet is whitelisted.');

  const opsStep = s === 'APPROVED'
    ? STEP('done', 'Operations enabled', 'Your dashboard and settlement operations are unlocked.')
    : STEP(['REJECTED', 'REVOKED'].includes(s) ? 'bad' : 'todo', 'Operations enabled', 'Unlocks once both checks above pass.');

  setHTML($('#onb-steps'), STEP('done', 'Application submitted', `Registered as client <span class="mono">${esc(state.config.clientId.slice(0, 8))}…</span>`) + walletStep + kycStep + opsStep);

  const banner = $('#onb-banner');
  const bannerHtml = {
    APPROVED: '<div><strong>You are approved.</strong><div class="muted">Settle customer payments, pay out to partners and process withdrawals.</div></div><button class="btn primary" data-goto="dashboard">Open dashboard →</button>',
    IN_REVIEW: '<div><strong>Application under review.</strong><div class="muted">A DAO member must whitelist your settlement wallet. This page updates automatically.</div></div>',
    KYC_PENDING: '<div><strong>Wallet whitelisted — KYC pending.</strong><div class="muted">A KYC administrator must verify your wallet on-chain before you can transact.</div></div>',
    REJECTED: `<div><strong>Application rejected.</strong><div class="muted">${esc(w?.reason || 'Contact VittaGems onboarding for details.')}</div></div>`,
    REVOKED: `<div><strong>Settlement wallet revoked.</strong><div class="muted">${esc(w?.reason || 'Contact VittaGems compliance.')}</div></div>`,
    NO_WALLET: '<div><strong>No settlement wallet registered.</strong><div class="muted">Register your wallet so the DAO can whitelist it.</div></div><button class="btn primary" data-action="register-wallet">Register wallet</button>',
  }[s];
  banner.classList.toggle('hidden', !bannerHtml);
  banner.classList.toggle('warn-banner', ['REJECTED', 'REVOKED', 'NO_WALLET'].includes(s));
  if (bannerHtml) setHTML(banner, bannerHtml);

  const p = readRegistry()[state.config.wallet?.toLowerCase()] || null;
  const rows = [
    ['Company', esc(state.config.company)],
    ['Client ID', `<span class="mono">${esc(state.config.clientId)}</span>`],
    ['Settlement wallet', `<span class="mono">${esc(state.config.wallet || '—')}</span>`],
  ];
  if (p) {
    rows.push(['Registration no.', esc(p.registrationNo || '—')], ['Country', esc(p.country || '—')], ['Business type', esc(p.businessType || '—')],
      ['Contact', `${esc(p.contactName || '—')} · ${esc(p.contactEmail || '')}`], ['Monthly volume', p.monthlyVolume ? `$${fmt(p.monthlyVolume)}` : '—'],
      ['Corridors', esc(p.corridors || '—')], ['Submitted', p.submittedAt ? new Date(p.submittedAt).toLocaleString() : '—']);
  }
  setHTML($('#onb-profile'), rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join(''));

  setHTML($('#onb-wallets'), live.wallets.length
    ? live.wallets.map((x) => `<div class="m"><span>${esc(x.label)}<div class="addr">${esc(x.address)}</div></span>
        <span>${badge(x.status === 'PENDING' ? 'PENDING_WALLET' : x.status, x.status)}</span></div>`).join('')
    : `<div class="muted">${live.walletsLoaded ? 'No wallets registered yet.' : 'Loading…'}</div>`);
}

function renderWalletBanner() {
  const el = $('#wallet-banner');
  const s = onboardingStatus();
  if (s === 'APPROVED' || s === 'CHECKING') { el.classList.add('hidden'); el.__html = null; return; }
  el.classList.remove('hidden');
  setHTML(el, `<div><strong>Settlement operations are locked</strong><div class="muted">Your onboarding is not complete yet.</div></div>
    <button class="btn primary" data-goto="onboarding">Onboarding status →</button>`);
}

function renderWalletCard() {
  const w = myWallet(), k = myKyc();
  const eth = live.ethAccount;
  const match = eth && eth.toLowerCase() === state.config.wallet.toLowerCase();
  const kycBadge = live.kyc && !live.kyc.enforced ? badge('ACTIVE', 'KYC NOT ENFORCED') : k?.isVerified ? badge('ACTIVE', 'KYC VERIFIED') : badge('PENDING_WALLET', 'KYC PENDING');
  setHTML($('#wallet-card'), `<dl class="kv">
      <dt>Address</dt><dd class="mono">${esc(state.config.wallet || '—')}</dd>
      <dt>Whitelist</dt><dd>${w ? badge(w.status === 'PENDING' ? 'PENDING_WALLET' : w.status, w.status) : '<span class="muted">—</span>'}</dd>
      <dt>KYC</dt><dd>${kycBadge}</dd>
      <dt>Browser wallet</dt><dd>${eth ? `<span class="mono">${short(eth)}</span> ${match ? badge('ACTIVE', 'MATCHES') : badge('FAILED', 'DIFFERENT WALLET')}` : '<span class="muted">not connected</span>'}</dd>
    </dl>
    <div class="actions" style="margin-top:12px"><button class="btn" data-action="connect-eth">${eth ? 'Reconnect' : 'Connect'} browser wallet</button></div>
    ${eth && !match ? '<p class="muted small">The connected wallet is not your registered settlement wallet. Settlement always uses the registered wallet.</p>' : ''}`);
}

function renderStats() {
  const inv = state.invoices;
  const onChain = inv.filter((i) => ['SETTLED', 'TRANSFERRED', 'WITHDRAWING', 'CLOSED', 'PAYING_OUT'].includes(i.status));
  const awaiting = inv.filter((i) => ['AWAITING_DAO', 'MINTING', 'SUBMITTING'].includes(i.status));
  const rejected = inv.filter((i) => i.status === 'REJECTED');
  const locked = state.withdrawals.filter((w) => ACTIVE_WD.includes(w.status));
  const closed = state.withdrawals.filter((w) => w.status === 'SETTLED');
  const cards = [
    ['Fiat collected', `$${fmt(sum(inv))}`, `${inv.length} invoices`],
    ['Settled on-chain', `$${fmt(sum(onChain))}`, `${onChain.length} DAO-approved`],
    ['Awaiting DAO', `$${fmt(sum(awaiting))}`, `${awaiting.length} pending · ${rejected.length} rejected`],
    ['Locked for withdrawal', `$${fmt(sum(locked))}`, `${locked.length} in verification`],
    ['Cash-outs completed', `$${fmt(sum(closed))}`, `${closed.length} burned`],
  ];
  setHTML($('#stats'), cards.map(([l, v, s]) => `<div class="stat"><div class="label">${l}</div><div class="value">${v}</div><div class="sub">${s}</div></div>`).join(''));
}

function renderActivity() {
  const items = [
    ...state.invoices.map((i) => ({ at: i.createdAt, text: `Invoice ${i.ref} · ${i.customer} · $${fmt(i.amount)}`, status: i.status })),
    ...state.payouts.map((p) => ({ at: p.createdAt, text: `Payout ${p.ref} → ${short(p.toAddress)}`, status: p.status })),
    ...state.withdrawals.map((w) => ({ at: w.createdAt, text: `Withdrawal ${w.ref} · ${w.bank?.holder || ''}`, status: w.status })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10);
  setHTML($('#activity'), items.length
    ? items.map((x) => `<div class="item"><div>${esc(x.text)} ${badge(x.status)}</div><div class="when">${when(x.at)}</div></div>`).join('')
    : '<div class="muted">No activity yet — record a customer payment to begin.</div>');
}

function verificationBlock(v, { deposit } = {}) {
  if (!v) return '';
  const parts = [];
  if (v.state === 'PENDING') {
    parts.push(`<div>${voteBar(v)} ${v.votesFor}/${v.quorumRequired} approvals${v.votesAgainst ? ` · ${v.votesAgainst} against` : ''} · closes in ${countdown(v.expiresAt)}</div>`);
    if (!deposit && v.awaitingPayoutProof) parts.push('<div class="note">Voting opens once you submit the payout reference.</div>');
    if (v.extensionCount) parts.push(`<div>Bank delay flagged · extended ${v.extensionCount}/${v.maxExtensions}</div>`);
  } else if (v.resolutionMessage) {
    const good = ['APPROVED', 'EXECUTED'].includes(v.state);
    parts.push(`<div class="note ${good ? 'good' : 'bad'}">${esc(v.resolutionMessage)}</div>`);
  }
  return `<div class="verif">${parts.join('')}</div>`;
}

function renderInvoices() {
  const ok = approved();
  const rows = state.invoices.map((i) => {
    const canSettle = ['RECORDED', 'FAILED'].includes(i.status);
    return `<tr>
      <td><strong>${esc(i.ref)}</strong><div class="muted mono">${esc(i.corridor)}</div></td>
      <td>${esc(i.customer)}</td>
      <td>$${fmt(i.amount)} <span class="muted">${esc(i.currency)}</span></td>
      <td><span class="mono">${esc(i.utr || '—')}</span>${i.payer ? `<div class="muted small-inline">${esc(i.payer)}</div>` : ''}</td>
      <td>${badge(i.status)}${verificationBlock(i.verification, { deposit: true })}${i.error && i.status !== 'REJECTED' ? `<div class="err">${esc(i.error)}</div>` : ''}
          ${(i.docs || []).length ? `<div class="muted small-inline">📎 ${i.docs.map(esc).join(', ')}</div>` : ''}
          ${i.status === 'AWAITING_DAO' && i.depositId ? `<input class="file-mini" type="file" data-attach="deposits" data-id="${i.depositId}" data-local="${i.id}" title="Attach another proof document" />` : ''}</td>
      <td>${txLink(i.txHash) || '<span class="muted">—</span>'}</td>
      <td>${canSettle ? `<button class="btn sm primary" data-action="settle" data-id="${i.id}" ${ok ? '' : 'disabled'}>${i.status === 'FAILED' ? 'Retry' : 'Settle on-chain'}</button>` : ''}
          ${['RECORDED', 'FAILED', 'REJECTED'].includes(i.status) ? `<button class="btn sm" data-action="del-invoice" data-id="${i.id}" title="Remove from your books (local only)">✕</button>` : ''}</td>
    </tr>`;
  });
  setHTML($('#tbl-invoices'), rows.join('') || '<tr><td class="empty" colspan="7">No invoices yet. Record a payment or seed samples.</td></tr>');

  const settled = state.invoices.filter((i) => i.status === 'SETTLED');
  const opts = settled.map((i) => `<option value="${esc(i.ref)}">${esc(i.ref)} — $${fmt(i.amount)} (${esc(i.customer)})</option>`).join('');
  setHTML($('#sel-payout-invoice'), opts || '<option value="">— no settled invoices —</option>');
  setHTML($('#sel-wd-invoice'), opts || '<option value="">— no settled invoices —</option>');
}

function renderPayouts() {
  const rows = state.payouts.map((p) => `<tr>
    <td><strong>${esc(p.ref)}</strong></td>
    <td><span class="mono" title="${esc(p.toAddress)}">${short(p.toAddress)}</span></td>
    <td>$${fmt(p.amount)}</td>
    <td>${badge(p.status)}${p.error ? `<div class="err">${esc(p.error)}</div>` : ''}</td>
    <td>${txLink(p.txHash) || '<span class="muted">—</span>'}</td>
    <td><button class="btn sm" data-action="del-payout" data-id="${p.id}">✕</button></td>
  </tr>`);
  setHTML($('#tbl-payouts'), rows.join('') || '<tr><td class="empty" colspan="6">No payouts yet.</td></tr>');
}

function withdrawalActions(w) {
  const v = w.verification;
  const canExtend = v && v.state === 'PENDING' && v.extensionCount < v.maxExtensions;
  const extendBtn = canExtend ? `<button class="btn sm" data-action="extend-wd" data-id="${w.id}" title="Flag a bank delay">⏱ Bank delay +${live.daoConfig?.extensionMinutes ?? ''}m</button>` : '';
  if (w.status === 'LOCKED') {
    return `<div class="inline-act"><input data-draft="payout:${w.id}" placeholder="Payout UTR" value="${esc(drafts[`payout:${w.id}`] || '')}" /><button class="btn sm primary" data-action="payout-proof" data-id="${w.id}">Submit payout proof</button></div>
      <div class="inline-act"><input class="file-mini" type="file" data-pending="${w.id}" title="Attach the payout receipt" />${extendBtn}</div>`;
  }
  if (w.status === 'PAYOUT_SUBMITTED') {
    return `<div class="muted">Awaiting DAO verification</div>
      <div class="inline-act"><input class="file-mini" type="file" data-attach="withdrawals" data-id="${w.id}" data-local="${w.id}" title="Attach the payout receipt" />${extendBtn}</div>`;
  }
  if (w.status === 'REQUESTED' && !daoOn()) return `<button class="btn sm primary" data-action="fiat-sent" data-id="${w.id}">💸 Fiat sent → close</button>`;
  if (w.status === 'LOCK_PENDING') return '<div class="muted">Locking funds on-chain…</div>';
  return '';
}

function renderWithdrawals() {
  const rows = state.withdrawals.map((w) => {
    const v = w.verification;
    const note = w.status === 'RELEASED' || w.status === 'SETTLED' ? w.message : null;
    return `<tr>
      <td><span class="mono">${w.id ? short(w.id) : '—'}</span></td>
      <td><strong>${esc(w.ref)}</strong></td>
      <td>$${fmt(w.amount)}</td>
      <td>${esc(w.bank?.holder || '')}<div class="muted mono">${esc(w.bank?.accountNumber || '')} · ${esc(w.bank?.ifsc || '')}</div></td>
      <td>${badge(w.status)}${(w.docs || []).length ? `<div class="muted small-inline">📎 ${w.docs.map(esc).join(', ')}</div>` : ''}${v && v.state === 'PENDING' ? verificationBlock(v) : ''}${note ? `<div class="verif"><div class="note ${w.status === 'SETTLED' ? 'good' : 'bad'}">${esc(note)}</div></div>` : ''}${w.error ? `<div class="err">${esc(w.error)}</div>` : ''}</td>
      <td>${txLink(w.lockTxHash, 'lock')}${txLink(w.burnTxHash, 'burn')}${txLink(w.releaseTxHash, 'release')}${!w.lockTxHash && !w.burnTxHash && !w.releaseTxHash ? '<span class="muted">—</span>' : ''}</td>
      <td>${withdrawalActions(w)}</td>
    </tr>`;
  });
  setHTML($('#tbl-withdrawals'), rows.join('') || '<tr><td class="empty" colspan="7">No withdrawal requests yet.</td></tr>');
}

function renderAccount() {
  guarded('#form-account', () => {
    const f = $('#form-account');
    f.company.value = state.config.company; f.clientId.value = state.config.clientId;
    f.wallet.value = state.config.wallet; f.apiKey.value = state.config.apiKey; f.baseUrl.value = state.config.baseUrl;
  });
}

function renderLog() {
  $('#log-count').textContent = state.log.length;
  const cls = (s) => (typeof s === 'number' ? `s${String(s)[0]}` : 'sN');
  setHTML($('#log'), state.log.length ? state.log.map((e) => `<details>
    <summary><span class="method ${esc(e.method)}">${esc(e.method)}</span><span>${esc(e.path)}</span><span class="status ${cls(e.status)}">${esc(e.status)}</span>${e.idem ? `<span class="muted">idem:${esc(e.idem)}</span>` : ''}<span class="ms">${Math.round(e.ms)} ms · ${when(e.at)}</span></summary>
    ${e.req ? `<div class="pre-label">Request</div><pre>${esc(JSON.stringify(e.req, null, 2))}</pre>` : ''}
    <div class="pre-label">Response</div><pre>${esc(JSON.stringify(e.res, null, 2))}</pre>
  </details>`).join('') : '<div class="muted">No API calls yet.</div>');
}

function tickCountdowns() {
  $$('[data-expires]').forEach((el) => {
    const s = Math.round((new Date(el.dataset.expires).getTime() - Date.now()) / 1000);
    if (s <= 0) { el.textContent = 'closing…'; el.classList.add('urgent'); return; }
    const m = Math.floor(s / 60), sec = String(s % 60).padStart(2, '0');
    el.textContent = m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}:${sec}`;
    el.classList.toggle('urgent', s < 60);
  });
}

/* ── wiring ────────────────────────────────────────────────────────────── */
const OPS_TABS = ['dashboard', 'payments', 'payouts', 'withdrawals'];
function showTab(name) {
  if (!signedIn() && name !== 'auth') name = 'auth';
  if (signedIn() && name === 'auth') name = 'onboarding';
  if (OPS_TABS.includes(name) && !approved()) {
    if (onboardingStatus() !== 'CHECKING') toast('Operations unlock once your onboarding is approved', 'warn');
    name = 'onboarding';
  }
  $$('.nav-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${name}`));
}
$$('.nav-btn[data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

document.addEventListener('input', (e) => {
  const key = e.target.dataset?.draft;
  if (key) drafts[key] = e.target.value;
});

// File inputs: either upload straight away, or hold the file until the record exists.
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.type !== 'file' || !el.files?.length || !el.closest('#tab-payments, #tab-withdrawals')) return;
  const file = el.files[0];
  if (el.dataset.attach) {
    attachDoc(el.dataset.attach, el.dataset.id, file, el.dataset.local);
    el.value = '';
  } else if (el.dataset.pending) {
    pendingDocs[el.dataset.pending] = file;
    toast(`${file.name} will be attached with the payout reference`, 'info');
  }
});

document.addEventListener('click', async (e) => {
  const go = e.target.closest('[data-goto]'); if (go) showTab(go.dataset.goto);
  const tog = e.target.closest('[data-toggle-secret]');
  if (tog) {
    const i = tog.closest('form')[tog.dataset.toggleSecret];
    i.type = i.type === 'password' ? 'text' : 'password'; tog.textContent = i.type === 'password' ? 'Show' : 'Hide';
    return;
  }
  const a = e.target.closest('[data-action]'); if (!a) return;
  const { action, id } = a.dataset;
  if (action === 'settle') settleInvoice(id);
  if (action === 'payout-proof') submitPayoutProof(id);
  if (action === 'extend-wd') extendWithdrawal(id);
  if (action === 'fiat-sent') confirmFiatSentDirect(id);
  if (action === 'logout') logout();
  if (action === 'connect-eth') { await connectEthWallet(); render(); }
  if (action === 'register-wallet') {
    try {
      const r = await api('POST', '/wallets', { body: { address: state.config.wallet, label: `${state.config.company} settlement wallet` } });
      toast(`Wallet submitted for DAO approval (${r.data.status})`, 'ok');
      await loadWallets(); render();
    } catch (err) { toast(err.message, 'bad'); }
  }
  if (action === 'del-invoice') { state.invoices = state.invoices.filter((i) => i.id !== id); save(); render(); }
  if (action === 'del-payout') { state.payouts = state.payouts.filter((p) => p.id !== id); save(); render(); }
});

/* signed-out forms */
$('#form-onboard').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter; if (btn) btn.disabled = true;
  try { await apply(e.target); } catch (err) { toast(err.message, 'bad'); }
  finally { if (btn) btn.disabled = false; }
});
$('#btn-gen-wallet').addEventListener('click', () => { $('#form-onboard').wallet.value = randomAddress(); });
$('#btn-use-connected').addEventListener('click', async () => {
  const acct = await connectEthWallet();
  if (acct) $('#form-onboard').wallet.value = acct;
});
$('#form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = e.target.apiKey.value.trim();
  try { await login(key); e.target.reset(); }
  catch (err) { toast(err.status === 401 ? 'Invalid partner API key' : err.message, 'bad'); }
});
$('#form-base').addEventListener('submit', (e) => {
  e.preventDefault();
  state.config.baseUrl = e.target.baseUrl.value.trim().replace(/\/$/, '');
  save(); checkHealth(); toast('Saved', 'ok');
});
$('#btn-copy-key').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#new-key').value); toast('API key copied', 'ok'); }
  catch { $('#new-key').select(); toast('Select and copy the key manually', 'warn'); }
});
$('#chk-saved-key').addEventListener('change', (e) => { $('#btn-continue').disabled = !e.target.checked; });
$('#btn-continue').addEventListener('click', async () => {
  const key = $('#new-key').value;
  try {
    await login(key);
    $('#new-key').value = '';
    $('#new-key-card').classList.add('hidden');
    $('#auth-grid').classList.remove('hidden');
  } catch (err) { toast(err.message, 'bad'); }
});

/* signed-in forms */
$('#form-payment').addEventListener('submit', (e) => {
  e.preventDefault(); const f = e.target;
  const ref = f.invoice.value.trim();
  recordPayment({ customer: f.customer.value.trim(), invoice: ref, amount: f.amount.value, currency: f.currency.value.trim() || 'USD', corridor: f.corridor.value.trim(), utr: f.utr.value.trim(), payer: f.payer.value.trim() });
  // Hold the file in memory; it is uploaded once the deposit exists on settle.
  const created = invoiceByRef(ref);
  if (created && f.doc.files?.length) {
    pendingDocs[created.id] = f.doc.files[0];
    toast(`${f.doc.files[0].name} will be attached when you settle ${ref}`, 'info');
  }
  ['customer', 'invoice', 'amount', 'utr', 'payer'].forEach((k) => { f[k].value = ''; });
  f.doc.value = '';
});
$('#btn-seed').addEventListener('click', () => {
  const n = Date.now().toString().slice(-5);
  [['Alice Sharma', 1000, 'ICIC', 'NEFT from ICICI a/c ending 4411'], ['Bob Mehta', 2500, 'HDFC', 'IMPS from HDFC a/c ending 0932'], ['Carol Iyer', 750, 'SBIN', 'RTGS from SBI a/c ending 7710']]
    .forEach(([c, a, bank, payer], i) => recordPayment({ customer: c, invoice: `INV-${n}-${i + 1}`, amount: a, currency: 'USD', corridor: 'IN-IN', utr: randomUtr(bank), payer }));
});
$('#form-payout').addEventListener('submit', (e) => {
  e.preventDefault(); const f = e.target;
  if (!f.ref.value) return toast('No settled invoice to pay out', 'warn');
  createPayout(f.ref.value, f.toAddress.value.trim());
});
$('#form-withdrawal').addEventListener('submit', (e) => {
  e.preventDefault(); const f = e.target;
  if (!f.ref.value) return toast('No settled invoice to withdraw', 'warn');
  requestWithdrawal(f.ref.value, { holder: f.holder.value.trim(), accountNumber: f.account.value.trim(), ifsc: f.ifsc.value.trim() }, f.window.value);
});
$('#form-account').addEventListener('submit', (e) => {
  e.preventDefault();
  state.config.baseUrl = e.target.baseUrl.value.trim().replace(/\/$/, '');
  save(); render(); checkHealth(); toast('Settings saved', 'ok');
});
$('#btn-test-conn').addEventListener('click', async () => {
  await checkHealth();
  try { const r = await api('GET', '/client'); toast(`Authenticated as ${r.data.name} (${r.data.BlockchainAccounts?.length || 0} wallet)`, 'ok'); } catch (e) { toast(e.message, 'bad'); }
});
$('#btn-logout').addEventListener('click', logout);
$('#btn-reset').addEventListener('click', () => {
  if (!confirm(`Clear ${state.config.company}'s local invoices, payouts, withdrawals and log from this browser? Server-side records are not affected.`)) return;
  Object.assign(state, emptyData()); save(); render(); toast('Local data cleared', 'ok');
});
$('#btn-clear-log').addEventListener('click', () => { state.log = []; save(); renderLog(); });

// Another tab signing in or out must not leave this tab acting for the wrong partner.
window.addEventListener('storage', (e) => {
  if (e.key !== SESSION_KEY) return;
  const next = read(SESSION_KEY);
  if ((next?.clientId || '') !== state.config.clientId) location.reload();
});

/* boot */
render();
showTab(signedIn() ? 'onboarding' : 'auth');
checkHealth().then(async () => {
  if (!signedIn()) return;
  await Promise.all([loadWallets(), loadKyc()]); lastKyc = Date.now();
  render();
  if (approved()) showTab('dashboard');
});
setInterval(refreshAll, REFRESH_MS);
setInterval(tickCountdowns, 1000);
setInterval(loadDaoConfig, 15000);
