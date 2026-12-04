# VittaGems Settlement API Service

A highly secure, robust, and scalable backend API service built in Node.js + TypeScript to act as the bridge between third-party payment platforms, the VittaGems API, and the VittaGems smart contracts on a standard EVM network. There is no mock mode: every flow executes real on-chain transactions. See [VittaGems-Service.md](VittaGems-Service.md) for the architecture.

## Features

- **API Key & Scope Auth**: API keys are securely hashed via HMAC. Each key supports fine-grained scopes (e.g., `MINT`, `TRANSFER`).
- **Idempotency**: Prevents double-spending and duplicate blockchain operations via strict `Idempotency-Key` headers.
- **Asynchronous Blockchain Engine**: Uses BullMQ + Redis to queue transactions (Mint, Transfer, Burn) ensuring fast HTTP responses and reliable blockchain interactions.
- **Webhook Delivery**: Notifies third-party integrators asynchronously with built-in retries and HMAC signatures.
- **Modular Clean Architecture**: Separated domain models (Clients, Deposits, Mint, Transfers, Withdrawals, Admin).
- **PostgreSQL + Prisma**: Strongly typed database ORM with automated migrations.

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/en/) (v18+)
- [Docker](https://www.docker.com/) & Docker Compose

### Environment Setup

Copy the sample environment file:
```bash
cp .env.example .env
```
Ensure that `API_KEY_SECRET` and `JWT_SECRET` are set to secure random strings.

Set the chain configuration (see [`VittaGems-Service.md`](VittaGems-Service.md) and `.env.example`):
`RPC_URL`, `CHAIN_ID`, `VITTAGEM_CONTRACT_ADDRESS`, `KYC_REGISTRY_ADDRESS`, the operator key
`BLOCKCHAIN_PRIVATE_KEY` and one key per DAO member in `DAO_MEMBER_KEYS`. The server refuses to start
if the RPC, chain id, contract bytecode or `kycRegistry()` linkage is wrong.

Admin KYC endpoints (`/admin/partners/:address/kyc`) use `KYC_ADMIN_API_KEY` (at least 32
characters) as `Authorization: Bearer <KYC_ADMIN_API_KEY>`; they fail closed if it is unset.
`claimsHash` must be the hash of real off-chain KYC evidence - no identity data goes on-chain.

### Run via Docker (Database & Redis)

Start the required infrastructure (PostgreSQL & Redis):
```bash
docker-compose up -d
```

### Install Dependencies & Initialize Database

```bash
npm install
npm run db:push     # Synchronizes Prisma schema with PostgreSQL
npm run db:generate # Generates TypeScript definitions for Prisma
```

### Start the Application

```bash
# Run in development mode (auto-reload)
npm run dev

# Or build and start for production
npm run build
npm start
```

## API Documentation

Once the server is running (default is `http://localhost:3000`), you can view the complete interactive OpenAPI/Swagger documentation at:

**[http://localhost:3000/api-docs](http://localhost:3000/api-docs)**

### Standard Flow Example

1. **Register client:** `POST /api/v1/clients/register` (returns the API key once).
2. **Onboard the wallet:** a DAO member approves it with `POST /dao/wallets/{id}/approve`
   `{claimsHash, validUntil}` - runs `registerPartner` + `setIdentity` on-chain.
3. **Deposit:** `POST /api/v1/deposits` with the real `bankReference`, then upload proof to
   `POST /deposits/{id}/documents`.
4. **Submit for approval:** `POST /api/v1/mint` (`Idempotency-Key` header) queues
   `submitDepositProposal`; nothing is minted yet.
5. **DAO votes:** each member `POST /dao/proposals/{id}/votes` from their own wallet. At on-chain
   quorum the contract mints; `GET /mint/{id}` becomes `CONFIRMED`.
6. **Withdraw:** `POST /withdrawals` locks the settlement on-chain; upload payout proof and
   `POST /withdrawals/{id}/payout-proof`; DAO votes burn it (`SETTLED`) or release it (`RELEASED`).

```bash
npm test                # unit + HTTP integration suites
npm run verify:onchain  # read-only live check of RPC, contracts, roles, DAO config
npm run e2e:onchain     # live run of every flow (real transactions; see script header)
```

## Wallet whitelist and proof documents

Nothing settles to an address that is not ACTIVE in the whitelist **and** approved + KYC-verified
on-chain (`approvedPartners`, `kycRegistry.isVerified`). Approval, rejection and revocation are
described in [VittaGems-Service.md](VittaGems-Service.md).

Deposits and payouts carry supporting evidence. Files go up as the raw request body:

```bash
curl -X POST localhost:3000/api/v1/deposits/$DEPOSIT_ID/documents \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/pdf" -H "X-File-Name: statement.pdf" \
  --data-binary @statement.pdf
```

Images, PDF, text/CSV, Word and Excel up to `PROOF_MAX_MB`. Each file's SHA-256 is stored, and the
SHA-256 of the evidence is the `proofHash` / `payoutProofHash` written on-chain. Members read
documents at `GET /dao/documents/{id}`; clients read their own at `GET /documents/{id}`.

## Test portal (Vite + React + MetaMask)

`demo/portal/` is a three-portal web app for testing every flow step by step with real wallets:

| Portal | Who | What |
|---|---|---|
| **Admin** | contract admin wallet (`DEFAULT_ADMIN_ROLE`) | verify deployment and operator roles, add/remove DAO members (grants `DAO_MEMBER` on-chain from MetaMask) |
| **Client** | a company wallet | register, follow onboarding (PENDING → whitelisted by the DAO), sign in, then deposit, transfer, withdraw and watch live states |
| **DAO member** | a registered `DAO_MEMBER` wallet | checks the wallet is a DAO member, whitelists client wallets with KYC evidence, reviews evidence and votes (each vote is a MetaMask transaction) |

```bash
npm run dev                     # backend (port from .env, e.g. 5001)
cd demo/portal && cp .env.example .env   # set VITE_API_URL to the backend
npm install && npm run dev      # portal on http://localhost:4173
```

The **Start here** page has the step-by-step guide, and the **API calls** button shows every request the portal
sends. Use a different MetaMask account per role, all on Sepolia with a little ETH for gas.

> Run only **one** API server at a time - importing the queue starts the worker in-process.
