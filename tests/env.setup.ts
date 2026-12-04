// Runs before the test framework and any test file is loaded (Jest `setupFiles`),
// so `src/config/env.ts` sees a valid environment on first import and doesn't
// call process.exit(1). dotenv.config() (invoked inside env.ts) never overwrites
// variables that are already set, so these values win.
process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.PORT = process.env.PORT || '3000';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/vitagems_test?schema=public';
process.env.REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || 'test-api-key-secret-value';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-value';
process.env.RPC_URL = process.env.RPC_URL || 'http://localhost:8545';
process.env.CHAIN_ID = process.env.CHAIN_ID || '11155111';
process.env.VITTAGEM_CONTRACT_ADDRESS = process.env.VITTAGEM_CONTRACT_ADDRESS || '0xBeC718035fcd100A6949B768Aa7861D353079d5B';
process.env.KYC_REGISTRY_ADDRESS = process.env.KYC_REGISTRY_ADDRESS || '0x9abd7C94EA3Dbf71D1FCd2c81A9A60B9365AA9a0';
process.env.KYC_ADMIN_API_KEY = process.env.KYC_ADMIN_API_KEY || 'test-kyc-admin-key-value-at-least-32-characters';
// Well-known public Hardhat test account #0 key — not a real secret, safe for local/test use.
// (The all-zero key is rejected by secp256k1: it must satisfy 0 < key < curve order.)
process.env.BLOCKCHAIN_PRIVATE_KEY = process.env.BLOCKCHAIN_PRIVATE_KEY || '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
process.env.WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'test-webhook-secret-value';
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'error';
