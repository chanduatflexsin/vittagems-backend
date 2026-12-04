/**
 * Read-only verification of the live deployment: RPC, CHAIN_ID, bytecode at both contracts,
 * kycRegistry() linkage, operator / issuer / DAO member roles and the DAO configuration.
 * Sends no transactions.
 *
 *   npm run verify:onchain
 */
import { env } from '../src/config/env';
import { blockchainService } from '../src/blockchain/BlockchainService';
import { kycComplianceService } from '../src/blockchain/KYCComplianceService';
import { daoSigners } from '../src/blockchain/DaoSignerRegistry';

async function main() {
  console.log('VittaGems on-chain verification');
  console.log(`  RPC:        ${env.RPC_URL}`);
  console.log(`  Chain ID:   ${env.CHAIN_ID}`);
  console.log(`  Settlement: ${env.VITTAGEM_CONTRACT_ADDRESS}`);
  console.log(`  KYC:        ${env.KYC_REGISTRY_ADDRESS}`);

  await blockchainService.preflight();
  console.log('  ✓ preflight (RPC, chain id, bytecode, kycRegistry linkage)');

  const op = blockchainService.signerAddress;
  for (const role of ['TREASURY_ADMIN', 'SETTLEMENT_AGENT'] as const) {
    const ok = await blockchainService.hasRole(role, op);
    console.log(`  ${ok ? '✓' : '✗'} operator ${op} ${role}`);
  }
  for (const w of await kycComplianceService.preflightWarnings()) console.log(`  ✗ ${w}`);
  console.log(`  KYC issuer: ${kycComplianceService.issuerAddress}`);

  for (const address of daoSigners.addresses()) {
    const ok = await blockchainService.hasRole('DAO_MEMBER', address);
    console.log(`  ${ok ? '✓' : '✗'} DAO member signer ${address} DAO_MEMBER`);
  }
  console.log('  DAO config:', await blockchainService.getDaoConfig());
}

main().catch((e) => {
  console.error('✗', e.message ?? e);
  process.exit(1);
});
