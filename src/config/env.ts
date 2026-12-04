import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.string().default('3000').transform(Number),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  API_KEY_SECRET: z.string().min(16),
  JWT_SECRET: z.string().min(16),
  // ── Standard EVM network (Sepolia / BSC / any custom EVM) ─────
  RPC_URL: z.string().url(),
  // Optional second RPC used only for eth_getLogs (finding mint/burn transaction hashes). Some public
  // RPCs refuse logs; point this at one that serves them (e.g. https://ethereum-sepolia-rpc.publicnode.com).
  // Minimum gap between RPC calls (ms). 220 keeps a 5 req/s public endpoint under its limit.
  RPC_MIN_INTERVAL_MS: z.string().default('220').transform(Number),
  LOGS_RPC_URL: z.string().url().optional(),
  CHAIN_ID: z.string().transform(Number),
  // VittaGemsSettlement (inherits VittaGemsRBAC)
  VITTAGEM_CONTRACT_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  // KYCComplianceRegistry - must equal VittaGemsSettlement.kycRegistry()
  KYC_REGISTRY_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  // Operator wallet: TREASURY_ADMIN (registerPartner, withdrawal admin calls) and
  // SETTLEMENT_AGENT (transfer). DEFAULT_ADMIN on the contract lets it self-grant the latter.
  BLOCKCHAIN_PRIVATE_KEY: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
  // Wallet holding CLAIM_ISSUER_ROLE on the KYC registry. Defaults to the operator wallet.
  KYC_ISSUER_PRIVATE_KEY: z.string().regex(/^0x[a-fA-F0-9]{64}$/).optional(),
  KYC_ADMIN_API_KEY: z.string().min(32).optional(),

  // JSON object { "<DAO member wallet address>": "<private key>" }. Each DAO member votes with
  // its own DAO_MEMBER wallet; the API never votes with the operator key. Replace with a
  // custody/KMS signer by implementing DaoSigner (src/blockchain/DaoSignerRegistry.ts).
  DAO_MEMBER_KEYS: z
    .string()
    .default('{}')
    .transform((raw, ctx) => {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        for (const [addr, key] of Object.entries(parsed)) {
          if (!/^0x[a-fA-F0-9]{40}$/.test(addr) || !/^0x[a-fA-F0-9]{64}$/.test(String(key))) {
            throw new Error(`invalid entry for ${addr}`);
          }
        }
        return parsed as Record<string, string>;
      } catch (e: any) {
        ctx.addIssue({ code: 'custom', message: `DAO_MEMBER_KEYS must be a JSON map of address -> private key (${e.message})` });
        return z.NEVER;
      }
    }),

  // Decimals used when scaling fiat amounts to on-chain uint256 units.
  SETTLEMENT_TOKEN_DECIMALS: z.string().default('18').transform(Number),

  // Corridor label applied to deposits when a request does not supply one.
  DEFAULT_CORRIDOR: z.string().default('DEFAULT'),

  // How often the sweeper reconciles open proposals with the chain and expires lapsed ones.
  // (Quorum, voting windows and extension limits are contract config: setDaoConfig.)
  DAO_SWEEP_INTERVAL_SECONDS: z.string().default('10').transform(Number),

  // ── Proof documents ───────────────────────────────────────────
  PROOF_STORAGE_DIR: z.string().default('storage/proofs'),
  PROOF_MAX_MB: z.string().default('10').transform(Number),

  WEBHOOK_SECRET: z.string().min(16),
  // Per-IP request cap per 15-minute window for /api routes.
  RATE_LIMIT_MAX: z.string().default('100').transform(Number),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']).default('info'),
});

const _env = envSchema.safeParse(process.env);

if (!_env.success) {
  console.error('❌ Invalid environment variables:', _env.error.format());
  process.exit(1);
}

export const env = _env.data;
