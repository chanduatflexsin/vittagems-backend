import app from './app';
import { env } from './config/env';
import { logger } from './utils/logger';
import { blockchainService } from './blockchain/BlockchainService';
import { DaoService } from './modules/dao/dao.service';

const startServer = async () => {
  try {
    // Fail fast if the chain or contracts are misconfigured (RPC, CHAIN_ID, bytecode at the
    // settlement and KYC registry addresses, kycRegistry() linkage) rather than accepting
    // requests that would all fail at the worker.
    await blockchainService.preflight();

    // Reconcile open DAO proposals with the chain and expire lapsed ones on-chain.
    DaoService.startSweeper();

    app.listen(env.PORT, () => {
      logger.info(`🚀 Server running in ${env.NODE_ENV} mode on port ${env.PORT}`);
    });
  } catch (error: any) {
    // Log the message explicitly: Error.message is non-enumerable, so passing the
    // error object alone serialises to metadata only and hides why startup failed.
    logger.error(`Failed to start server: ${error?.message ?? error}`, error);
    process.exit(1);
  }
};

startServer();
