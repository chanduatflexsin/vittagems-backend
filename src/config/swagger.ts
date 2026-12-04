import swaggerJSDoc from 'swagger-jsdoc';

const options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'VittaGems Settlement API',
      version: '1.0.0',
      description: [
        'API bridge between third-party payment platforms, the VittaGems API and the',
        'VittaGemsSettlement / KYCComplianceRegistry smart contracts on a standard EVM network.',
        'Every deposit, DAO vote, mint, transfer, withdrawal lock, payout proof and burn/release',
        'is a real on-chain transaction; the database mirrors chain state.',
        '',
        '### How to test manually',
        '1. **POST /clients/register** — create a client. Copy the returned `apiKey` (shown once)',
        '   and register a `blockchainAddress` (required for mint/transfer/withdraw).',
        '2. Click **Authorize** (top right) and paste the raw API key — it is sent as',
        '   `Authorization: Bearer <apiKey>`.',
        '3. **POST /wallets**, then a DAO member **POST /dao/wallets/{id}/approve** with the KYC evidence',
        '   hash: this runs `registerPartner` + `setIdentity` on-chain.',
        '4. **POST /deposits** with the real `bankReference`, upload proof to **/deposits/{id}/documents**,',
        '   then **POST /mint** (with an `Idempotency-Key`): the deposit proposal goes on-chain.',
        '5. DAO members vote with **POST /dao/proposals/{id}/votes**; at quorum the contract mints.',
        '6. **POST /transfers** / **POST /withdrawals** — settlement ops are keyed by the on-chain `referenceId`.',
      ].join('\n'),
    },
    servers: [
      {
        url: 'http://localhost:3000/api/v1',
        description: 'Development server',
      },
    ],
    tags: [
      { name: 'Auth', description: 'MetaMask wallet sign-in and client onboarding' },
      { name: 'Clients', description: 'Client onboarding and API-key issuance' },
      { name: 'Deposits', description: 'Fiat deposits and their bank references' },
      { name: 'Mint', description: 'Submit a deposit to the DAO; the contract mints on on-chain quorum' },
      { name: 'Transfers', description: 'Move a settlement between approved partners' },
      { name: 'Withdrawals', description: 'Lock a settlement, prove the fiat payout, DAO vote: burn or release' },
      { name: 'Wallets', description: 'Wallet whitelist: only approved addresses may hold settlement value' },
      { name: 'Documents', description: 'Proof documents (bank statements, receipts) attached to deposits and payouts' },
      { name: 'DAO', description: 'DAO verification: members review evidence and vote on-chain from their own DAO_MEMBER wallets' },
      { name: 'KYC Admin', description: 'Admin-only partner identity attestations on the KYC compliance registry' },
    ],
    components: {
      securitySchemes: {
        kycAdminAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'KYC_ADMIN_API_KEY',
          description: 'Dedicated KYC administrator credential; separate from client API keys.',
        },
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'API_KEY',
          description: 'Provide your API key in the format: Bearer vg_live_...',
        },
      },
      parameters: {
        DaoToken: {
          name: 'X-DAO-Token',
          in: 'header',
          required: true,
          description: 'DAO member token from POST /dao/members (vg_dao_...).',
          schema: { type: 'string' },
        },
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          description: 'Unique key (>= 10 chars) that makes the write operation safe to retry.',
          schema: { type: 'string', minLength: 10, example: 'idem-key-0001-abcdef' },
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            success: { type: 'boolean', example: false },
            error: {
              type: 'object',
              properties: {
                code: { type: 'string', example: 'VALIDATION_ERROR' },
                message: { type: 'string', example: 'referenceId is required' },
              },
            },
            request_id: { type: 'string', nullable: true },
          },
        },
        ClientRegisterRequest: {
          type: 'object',
          required: ['name', 'permissions'],
          properties: {
            name: { type: 'string', example: 'Acme Payments' },
            permissions: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['MINT', 'TRANSFER', 'WITHDRAW', 'WITHDRAW_STATUS', 'TRANSACTION_READ', 'DEPOSIT_WRITE'],
              },
              example: ['MINT', 'TRANSFER', 'WITHDRAW', 'WITHDRAW_STATUS', 'TRANSACTION_READ'],
            },
            blockchainAddress: {
              type: 'string',
              description: 'Optional partner wallet. Required (active) to call mint/transfer/withdraw.',
              example: '0x0133F71677B3de040CA09c63F285DE5EDD3912Be',
            },
          },
        },
        ClientRegisterResponse: {
          type: 'object',
          properties: {
            clientId: { type: 'string', example: 'a1b2c3d4-...' },
            name: { type: 'string', example: 'Acme Payments' },
            apiKey: {
              type: 'string',
              description: 'Raw API key — shown only once. Save it.',
              example: 'vg_live_9f8e7d...',
            },
            permissions: { type: 'array', items: { type: 'string' } },
            blockchainAddress: { type: 'string', nullable: true },
          },
        },
        DepositRequest: {
          type: 'object',
          required: ['amount', 'referenceId', 'bankReference'],
          properties: {
            amount: { type: 'string', example: '1000.00' },
            currency: { type: 'string', default: 'USD', example: 'USD' },
            referenceId: {
              type: 'string',
              description: 'Unique deposit reference; reused as the on-chain settlement key.',
              example: 'DEP-2026-0001',
            },
            bankReference: { type: 'string', description: 'Real bank transfer reference (UTR).', example: 'UTR-ICIC-554201' },
          },
        },
        MintRequest: {
          type: 'object',
          required: ['amount', 'referenceId', 'toAddress'],
          properties: {
            amount: {
              type: 'string',
              description: 'Ignored server-side — the mint is tied to the verified deposit amount.',
              example: '1000.00',
            },
            referenceId: {
              type: 'string',
              description: 'The deposit referenceId (PENDING_VERIFICATION, with proof uploaded) to submit for DAO approval.',
              example: 'DEP-2026-0001',
            },
            toAddress: {
              type: 'string',
              description: 'Partner wallet that receives the settlement (auto-registered on-chain).',
              example: '0x0133F71677B3de040CA09c63F285DE5EDD3912Be',
            },
            corridor: { type: 'string', example: 'US-MX', default: 'DEFAULT' },
          },
        },
        TransferRequest: {
          type: 'object',
          required: ['amount', 'fromAddress', 'toAddress', 'referenceId'],
          properties: {
            amount: { type: 'string', example: '1000.00' },
            fromAddress: {
              type: 'string',
              description: 'Sending partner wallet (must be owned by the calling client).',
              example: '0x0133F71677B3de040CA09c63F285DE5EDD3912Be',
            },
            toAddress: {
              type: 'string',
              description: 'Receiving partner wallet (must be an approved partner on-chain).',
              example: '0x218aCbE2Ee6fCe82D4586F2E634A56728b934F4c',
            },
            referenceId: {
              type: 'string',
              description: 'The MINTED settlement to transfer (whole-settlement move).',
              example: 'DEP-2026-0001',
            },
          },
        },
        WithdrawalRequest: {
          type: 'object',
          required: ['amount', 'bankDetails', 'fromAddress', 'referenceId'],
          properties: {
            amount: { type: 'string', example: '1000.00' },
            bankDetails: {
              type: 'object',
              example: { accountNumber: '000123456789', ifsc: 'HDFC0001234', name: 'Acme Payments' },
            },
            fromAddress: {
              type: 'string',
              description: 'Partner wallet being redeemed (must be owned by the calling client).',
              example: '0x0133F71677B3de040CA09c63F285DE5EDD3912Be',
            },
            referenceId: {
              type: 'string',
              description: 'The settlement to redeem/close on payout confirmation.',
              example: 'DEP-2026-0001',
            },
            windowMinutes: {
              type: 'integer',
              description: 'DAO mode: minutes allowed to pay out and get verified before funds are released (1-1440).',
              example: 15,
            },
          },
        },
        AcceptedTransaction: {
          type: 'object',
          properties: {
            transactionId: { type: 'string', example: 'f1e2d3c4-...' },
            status: { type: 'string', example: 'PENDING' },
            message: { type: 'string' },
          },
        },
        TransactionStatus: {
          type: 'object',
          properties: {
            transactionId: { type: 'string' },
            status: { type: 'string', enum: ['PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED'], example: 'CONFIRMED' },
            blockchainTxHash: { type: 'string', nullable: true },
            failureReason: { type: 'string', nullable: true },
          },
        },
      },
      responses: {
        ValidationError: {
          description: 'Invalid request (validation / bad state)',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        Unauthorized: {
          description: 'Missing or invalid API key',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        Forbidden: {
          description: 'Insufficient scope or no active blockchain account',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        NotFound: {
          description: 'Resource not found',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
        Conflict: {
          description: 'Duplicate or conflicting state',
          content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
        },
      },
    },
    security: [
      {
        bearerAuth: [],
      },
    ],
  },
  apis: ['./src/routes.ts', './src/modules/**/*.ts'],
};

export const swaggerSpec = swaggerJSDoc(options);
