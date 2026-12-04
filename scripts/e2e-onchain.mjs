/**
 * Headless version of the portal flow: real wallets, real Sepolia transactions, real API.
 * Not part of `npm test`.
 *
 * Environment
 *   E2E_ADMIN_KEY     private key of the contract admin (DEFAULT_ADMIN_ROLE); needs gas
 *   E2E_DAO_KEYS      JSON array of DAO member private keys, at least the on-chain quorum; each needs gas
 *   E2E_BASE          API base (default http://localhost:5001/api/v1)
 *   E2E_RPC           RPC URL (default https://ethereum-sepolia-rpc.publicnode.com)
 *   E2E_AMOUNT        default 10
 *
 *   node scripts/e2e-onchain.mjs
 *
 * Flow: admin signs in, grants DAO_MEMBER and registers members -> client onboards (signed) ->
 * DAO member whitelists it (registerPartner + setIdentity) -> client signs in, records a deposit with
 * proof, submits it -> members vote from their own wallets -> contract mints -> client locks a
 * withdrawal, submits the payout proof -> members vote -> contract burns.
 */
import crypto from 'crypto';
import { Contract, JsonRpcProvider, Wallet } from 'ethers';

const BASE = process.env.E2E_BASE || 'http://localhost:5001/api/v1';
const AMOUNT = process.env.E2E_AMOUNT || '10';
const provider = new JsonRpcProvider(process.env.E2E_RPC || 'https://ethereum-sepolia-rpc.publicnode.com', undefined, { batchMaxCount: 1 });
const adminKey = process.env.E2E_ADMIN_KEY;
const daoKeys = JSON.parse(process.env.E2E_DAO_KEYS || '[]');
if (!adminKey || daoKeys.length < 1) {
  console.error('Set E2E_ADMIN_KEY and E2E_DAO_KEYS (see the script header).');
  process.exit(2);
}

const ABI = [
  'function DAO_MEMBER() view returns (bytes32)',
  'function hasRole(bytes32,address) view returns (bool)',
  'function assignRole(bytes32,address)',
  'function voteOnDeposit(string,bool,string)',
  'function voteOnWithdrawal(string,bool,string)',
];
const run = Date.now().toString().slice(-8);

const call = async (method, path, { body, token, idem, raw, headers = {} } = {}) => {
  const h = { ...headers };
  if (!raw) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = `Bearer ${token}`;
  if (idem) h['Idempotency-Key'] = idem;
  const res = await fetch(BASE + path, { method, headers: h, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status} ${JSON.stringify(json.error ?? json)}`);
  return json.data;
};
const ok = (m) => console.log(`✓ ${m}`);
const until = async (label, fn, ms = 180_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error(`timed out waiting for ${label}`);
};
const signIn = async (wallet, role) => {
  const { message } = await call('POST', '/auth/nonce', { body: { address: wallet.address } });
  return call('POST', '/auth/login', { body: { address: wallet.address, signature: await wallet.signMessage(message), role } });
};

const admin = new Wallet(adminKey, provider);
const members = daoKeys.map((k) => new Wallet(k, provider));
const client = Wallet.createRandom(); // the company's settlement wallet (needs no gas)

// 1. Admin: DAO members
const adminSession = await signIn(admin, 'ADMIN');
ok('admin signed in');
const sys = await call('GET', '/admin/system', { token: adminSession.token });
const settlement = new Contract(sys.settlementAddress, ABI, admin);
for (const [i, m] of members.entries()) {
  if (!(await settlement.hasRole(sys.roles.DAO_MEMBER, m.address))) {
    await (await settlement.assignRole(sys.roles.DAO_MEMBER, m.address)).wait();
  }
  try {
    await call('POST', '/admin/dao-members', { token: adminSession.token, body: { name: `E2E member ${i + 1}`, walletAddress: m.address } });
    ok(`DAO member ${m.address} added`);
  } catch (e) {
    if (!/already registered/.test(e.message)) throw e;
    ok(`DAO member ${m.address} already registered`);
  }
}

// 2. Client onboarding (the wallet signature proves ownership)
const { message } = await call('POST', '/auth/nonce', { body: { address: client.address } });
await call('POST', '/onboarding/register', { body: { name: `E2E Co ${run}`, address: client.address, signature: await client.signMessage(message) } });
ok(`client ${client.address} registered (PENDING)`);

// 3. DAO whitelists it: registerPartner + setIdentity on-chain
const daoSessions = [];
for (const m of members) daoSessions.push(await signIn(m, 'DAO'));
const queue = await call('GET', '/dao/wallets?status=PENDING', { token: daoSessions[0].token });
const w = queue.items.find((x) => x.address.toLowerCase() === client.address.toLowerCase());
await call('POST', `/dao/wallets/${w.walletId}/approve`, {
  token: daoSessions[0].token,
  body: {
    claimsHash: '0x' + crypto.createHash('sha256').update(`kyc-${client.address}-${run}`).digest('hex'),
    validUntil: new Date(Date.now() + 30 * 86400_000).toISOString(),
  },
});
ok('wallet whitelisted on-chain');

// 4. Client signs in and deposits
const cs = await signIn(client, 'CLIENT');
const ref = `E2E-${run}`;
const dep = await call('POST', '/deposits', { token: cs.token, body: { amount: AMOUNT, currency: 'USD', referenceId: ref, bankReference: `UTR-${run}` } });
await call('POST', `/deposits/${dep.depositId}/documents`, {
  token: cs.token, raw: Buffer.from(`bank statement ${ref}`), headers: { 'Content-Type': 'text/plain', 'X-File-Name': 'statement.txt' },
});
const mint = await call('POST', '/mint', { token: cs.token, idem: `mint-${run}-12345`, body: { amount: AMOUNT, referenceId: ref, toAddress: client.address } });
await until('proposal on-chain', async () => (await call('GET', `/mint/${mint.transactionId}`, { token: cs.token })).status === 'AWAITING_APPROVAL');
ok('deposit proposal on-chain (PENDING_MINT_APPROVAL)');

// 5. DAO members vote from their own wallets, then the API verifies and syncs each vote
const vote = async (proposalId, referenceId, fn, i) => {
  const c = new Contract(sys.settlementAddress, ABI, members[i]);
  const tx = await c[fn](referenceId, true, 'verified');
  await tx.wait();
  return call('POST', `/dao/proposals/${proposalId}/votes/confirm`, { token: daoSessions[i].token, body: { txHash: tx.hash } });
};
let p;
for (let i = 0; i < members.length && p?.state !== 'EXECUTED'; i++) p = await vote(mint.proposalId, ref, 'voteOnDeposit', i);
await until('mint CONFIRMED', async () => (await call('GET', `/mint/${mint.transactionId}`, { token: cs.token })).status === 'CONFIRMED');
ok('contract minted after DAO quorum');

// 6. Withdrawal: lock -> payout proof -> DAO votes -> burn
const wd = await call('POST', '/withdrawals', {
  token: cs.token, idem: `wd-${run}-123456`, body: { amount: AMOUNT, bankDetails: { holder: 'E2E' }, fromAddress: client.address, referenceId: ref },
});
await until('withdrawal LOCKED', async () => (await call('GET', `/withdrawals/${wd.withdrawalId}`, { token: cs.token })).status === 'LOCKED');
await call('POST', `/withdrawals/${wd.withdrawalId}/documents`, {
  token: cs.token, raw: Buffer.from(`payout receipt ${ref}`), headers: { 'Content-Type': 'text/plain', 'X-File-Name': 'receipt.txt' },
});
await call('POST', `/withdrawals/${wd.withdrawalId}/payout-proof`, { token: cs.token, body: { payoutReference: `PAYOUT-${run}` } });
p = undefined;
for (let i = 0; i < members.length && p?.state !== 'EXECUTED'; i++) p = await vote(wd.proposalId, ref, 'voteOnWithdrawal', i);
await until('withdrawal SETTLED', async () => (await call('GET', `/withdrawals/${wd.withdrawalId}`, { token: cs.token })).status === 'SETTLED');
ok('contract burned the settlement after DAO quorum');
console.log('\nAll flows completed.');
