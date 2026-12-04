# VittaGems Settlement API Service

Node.js + TypeScript service that bridges third-party payment platforms and the VittaGems
settlement contracts on a **standard EVM network** (Sepolia, BSC, or any custom EVM chain).

There is no mock mode. Every deposit proposal, DAO vote, mint, transfer, withdrawal lock, payout
proof, burn/release and partner KYC attestation is a real signed transaction, and every state read
comes from the chain. The PostgreSQL database is a cache and an evidence store; the chain is the
source of truth.

## Contracts

| Contract | Env var | Sepolia |
|---|---|---|
| `VittaGemsSettlement` (inherits `VittaGemsRBAC`) | `VITTAGEM_CONTRACT_ADDRESS` | `0xBeC718035fcd100A6949B768Aa7861D353079d5B` |
| `KYCComplianceRegistry` | `KYC_REGISTRY_ADDRESS` | `0x9abd7C94EA3Dbf71D1FCd2c81A9A60B9365AA9a0` |

Sources are in [`contracts/`](contracts). The ABI used by the backend is
[`src/blockchain/abi.ts`](src/blockchain/abi.ts); keep it in sync with the contracts.

Roles (`VittaGemsRBAC`): `TREASURY_ADMIN`, `COMPLIANCE_OPERATOR`, `SETTLEMENT_AGENT`, `AUDITOR`,
`PARTNER`, `DAO_MEMBER`. `KYCComplianceRegistry` has `CLAIM_ISSUER_ROLE`.

### Wallets and roles

| Wallet | Env | Needs | Used for |
|---|---|---|---|
| Operator | `BLOCKCHAIN_PRIVATE_KEY` | `TREASURY_ADMIN`; `SETTLEMENT_AGENT` (self-granted on first use if it is `DEFAULT_ADMIN`) | `registerPartner`, `removePartner`, `submitDepositProposal`, `transfer`, `requestWithdrawal`, `submitWithdrawalPayoutProof`, `extendWithdrawalWindow`, `expire*Proposal` |
| KYC issuer | `KYC_ISSUER_PRIVATE_KEY` (defaults to operator) | `CLAIM_ISSUER_ROLE` on the registry | `setIdentity`, `revokeIdentity` |
| DAO members | their own wallets (MetaMask) | `DAO_MEMBER` on the settlement contract | `voteOnDeposit`, `voteOnWithdrawal` |

All wallets need native gas. The operator key never votes: each DAO member signs with its own
wallet (see [Authentication](#authentication-wallet-sign-in)).

## Startup preflight

`blockchainService.preflight()` runs before the server listens and aborts startup unless:

1. `RPC_URL` is reachable and reports `CHAIN_ID`.
2. Bytecode exists at `VITTAGEM_CONTRACT_ADDRESS` and `KYC_REGISTRY_ADDRESS`.
3. `VittaGemsSettlement.kycRegistry()` equals `KYC_REGISTRY_ADDRESS`.

Missing roles (operator `TREASURY_ADMIN` / `SETTLEMENT_AGENT`, issuer `CLAIM_ISSUER_ROLE`) are logged
as warnings.

## Flows and contract mapping

### Partner onboarding and KYC

```
POST /wallets                         client registers its wallet (PENDING)
POST /dao/wallets/:id/approve         { claimsHash, validUntil }
   -> VittaGemsSettlement.registerPartner(partner, name)           [TREASURY_ADMIN]
   -> KYCComplianceRegistry.setIdentity(partner, validUntil, claimsHash)  [CLAIM_ISSUER_ROLE]
   -> wallet ACTIVE (only after both transactions confirm)
POST /dao/wallets/:id/revoke          { reason }
   -> KYCComplianceRegistry.revokeIdentity + VittaGemsSettlement.removePartner
```

`claimsHash` must be the hash of the real off-chain KYC evidence the DAO member reviewed; the
backend rejects a missing or zero hash and never generates one. Admin endpoints
`GET|POST|DELETE /admin/partners/:address/kyc` (`KYC_ADMIN_API_KEY`) read/set/revoke the same
registry directly.

**Eligibility gate.** Before any mint, transfer or withdrawal is accepted (and again in the worker
just before signing) the backend reads, on-chain:
`approvedPartners(addr)`, `kycRegistry.isVerified(addr)` and `frozenAccounts(addr)`.

### Deposit → proof → DAO vote → mint

| Step | Endpoint | On-chain |
|---|---|---|
| 1 | `POST /deposits` `{amount, currency, referenceId, bankReference}` | none. Deposit `PENDING_VERIFICATION` |
| 1b | `POST /deposits/:id/documents` (raw body) | none. SHA-256 stored per document |
| 2 | `POST /mint` | queues `submitDepositProposal(referenceId, partner, amount, corridor, bankReference, proofHash)`. Settlement `PENDING_MINT_APPROVAL`, **nothing minted** |
| 3 | `POST /dao/proposals/:id/votes` `{decision, comment}` | member's own wallet calls `voteOnDeposit(referenceId, approve, comment)` (comment required when rejecting) |
| 4 | (automatic) | at `daoQuorum` approvals the contract mints and emits `MintCompleted`. Quorum rejections emit `DepositProposalRejected` |
| 5 | sweeper | after `expiresAt`, `expireDepositProposal(referenceId)` |

`proofHash` is the SHA-256 of the uploaded bank proof (one document: its digest; several: SHA-256
of their sorted digests). `POST /mint` fails if no document was uploaded. Proof documents can no
longer change once the proposal is on-chain.

DB states: deposit `PENDING_VERIFICATION → PENDING_MINT_APPROVAL → MINTED | REJECTED | EXPIRED`;
mint transaction `PENDING → SUBMITTED → AWAITING_APPROVAL → CONFIRMED | FAILED`.

### Transfer

`POST /transfers` verifies both partners are whitelisted and pass the on-chain eligibility gate, and
that the settlement is `MINTED`, owned by `fromAddress`, for exactly `amount` (the contract moves
whole settlements). The worker then calls `transfer(referenceId, to, amount)` as `SETTLEMENT_AGENT`.

### Withdrawal → lock → payout proof → DAO vote → burn or release

| Step | Endpoint | On-chain |
|---|---|---|
| 1 | `POST /withdrawals` | queues `requestWithdrawal(referenceId, windowSeconds)`: settlement `ON_HOLD` (`HoldPlaced`, `WithdrawalRequested`). Withdrawal `LOCK_PENDING → LOCKED` |
| 2 | `POST /withdrawals/:id/documents` then `POST /withdrawals/:id/payout-proof` `{payoutReference}` | `submitWithdrawalPayoutProof(referenceId, payoutBankReference, payoutProofHash)`. Withdrawal `PAYOUT_SUBMITTED` |
| 3 | `POST /withdrawals/:id/extend` `{reason}` | `extendWithdrawalWindow(referenceId)` (limited by `maxWithdrawalExtensions`) |
| 4 | `POST /dao/proposals/:id/votes` | member's wallet calls `voteOnWithdrawal(referenceId, approve, comment)`; blocked until the payout proof is on-chain |
| 4a | approvals reach `daoQuorum` | hold lifted, settlement burned (`CLOSED`, `BurnCompleted`) → withdrawal **`SETTLED`** |
| 4b | rejections reach `daoQuorum` | hold lifted, funds released (`MINTED`/`TRANSFERRED`, `WithdrawalRejected`) → withdrawal **`RELEASED`** |
| 5 | sweeper | after `expiresAt`, `expireWithdrawalProposal(referenceId)` → **`RELEASED`** |

The amount must equal the settlement amount. There is no direct "approve" endpoint: payouts are
verified only by the on-chain DAO vote.

## Authentication (wallet sign-in)

Three roles sign in with a wallet signature (EIP-191 `personal_sign`), no passwords:

1. `POST /auth/nonce {address}` returns a one-time message (5 min).
2. The wallet signs it; `POST /auth/login {address, signature, role}` returns a bearer token (8 h).

| Role | Allowed when | Used for |
|---|---|---|
| `ADMIN` | wallet holds `DEFAULT_ADMIN_ROLE` on the settlement contract | `/admin/*`: system check, DAO member list/add/remove |
| `DAO` | registered, active DAO member **and** holds `DAO_MEMBER` on-chain | `/dao/*`: whitelist wallets, review and vote |
| `CLIENT` | its wallet is `ACTIVE` in the whitelist (DAO-approved) | all client endpoints, same as an API key with every scope |

Client API keys still work for integrations; a wallet token is accepted anywhere an API key is.

### Client onboarding

```
POST /onboarding/register {name, address, signature}   wallet proves ownership; wallet = PENDING
GET  /onboarding/status/:address                       NOT_REGISTERED | PENDING | ACTIVE | REJECTED | REVOKED (+ on-chain tx hashes)
   ... DAO member approves: registerPartner + setIdentity on-chain ...
POST /auth/login {role: CLIENT}                        only succeeds once ACTIVE
GET  /client/overview                                  wallets, deposits, withdrawals, transactions and live settlements
```

### DAO members and voting

An admin adds a member in two steps: grant `DAO_MEMBER` on-chain with `assignRole` (signed by the admin
in MetaMask), then `POST /admin/dao-members {name, walletAddress}` (the API verifies the role on-chain).
A member votes **from their own wallet**: the portal sends `voteOnDeposit` / `voteOnWithdrawal` through
MetaMask and then calls `POST /dao/proposals/:id/votes/confirm {txHash}`; the API verifies the receipt is that
member's vote on that proposal, records it and syncs the outcome. No member key is held by the server.
(`POST /dao/proposals/:id/votes` still exists for server-signed votes when `DAO_MEMBER_KEYS` is configured.)

## Chain → database sync

[`DaoService.sync`](src/modules/dao/dao.service.ts) reads `getDepositProposal` /
`getWithdrawalProposal` / `getSettlement` and updates the DB. It is idempotent and driven from:

- the vote receipt (`MintCompleted`, `BurnCompleted`, `DepositProposalRejected`, `WithdrawalRejected`
  give the terminal transaction hash),
- the **sweeper** (`DAO_SWEEP_INTERVAL_SECONDS`), which reconciles every open proposal, so votes
  cast outside this API are still picked up (terminal hashes are recovered with `queryFilter`), and
  queues `process-expire` jobs for proposals past `expiresAt` on the **chain's clock**.

Quorum, voting windows and extension limits are contract configuration (`setDaoConfig`); read them
with `GET /dao/config`.

## Configuration

See [`.env.example`](.env.example). Removed: `QUORUM_RPC_URL`, `QUORUM_CHAIN_ID`, `KYC_CHAIN_ID`,
`KYC_COMPLIANCE_REGISTRY_ADDRESS`, `BLOCKCHAIN_MODE`, `SETTLEMENT_VERSION` and the v2 contract
addresses, `REDEMPTION_SINK_ADDRESS`, permissioning addresses, `DAO_VERIFICATION_ENABLED`, `DAO_QUORUM`
and the `DAO_*_WINDOW/EXTENSION` settings, `WALLET_WHITELIST_ENABLED` (always enforced).

## Data model changes

`prisma db push` applies the schema. Notable fields: `Deposit.bankReference/proofHash`,
`Withdrawal.referenceId/fromAddress/payoutReference/payoutProofHash`,
`Proposal.onChainStatus/payoutProofHash` and tx hashes (`requestTxHash`, `lockTxHash`, `proofTxHash`,
`executeTxHash`, `releaseTxHash`), `ProposalVote.txHash`, `DaoMember.walletAddress`,
`WhitelistedWallet.kycClaimsHash/kycValidUntil/registerTxHash/kycTxHash/revokeTxHash`,
`ProofDocument.depositId/withdrawalId`. The unused `Proposal.mode` and `Proposal.onChainId` columns
were dropped.

## Testing

```bash
npm test                 # unit + HTTP integration; chain access is stubbed in these suites only
npm run verify:onchain   # read-only live check of RPC, contracts, linkage, roles and DAO config
npm run e2e:onchain      # live Sepolia run of every flow (needs funded keys, see script header)
```
