/**
 * Human-readable ABIs for the deployed contracts. Mirrors contracts/*.sol exactly -
 * keep in sync when the contracts change.
 */

export const SETTLEMENT_STATUS = [
  "CREATED",
  "PENDING_MINT_APPROVAL",
  "MINTED",
  "TRANSFERRED",
  "PAYOUT_CONFIRMED",
  "CLOSED",
  "ON_HOLD",
  "FROZEN",
  "REJECTED",
] as const;
export type SettlementStatusName = (typeof SETTLEMENT_STATUS)[number];

export const PROPOSAL_STATUS = [
  "NONE",
  "PENDING",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
] as const;
export type ProposalStatusName = (typeof PROPOSAL_STATUS)[number];

const SETTLEMENT_TUPLE =
  "tuple(string referenceId, address partner, uint256 amount, uint8 status, uint256 createdAt, uint256 updatedAt, string corridor, string bankReference, bytes32 proofHash)";
const DEPOSIT_PROPOSAL_TUPLE =
  "tuple(string referenceId, address partner, uint256 amount, string corridor, string bankReference, bytes32 proofHash, uint256 approvals, uint256 rejections, uint256 expiresAt, uint8 status)";
const WITHDRAWAL_PROPOSAL_TUPLE =
  "tuple(string referenceId, address partner, uint256 amount, string payoutBankReference, bytes32 payoutProofHash, bool payoutProofSubmitted, uint256 approvals, uint256 rejections, uint256 expiresAt, uint256 extensionsUsed, uint8 previousStatus, uint8 status)";

export const SETTLEMENT_ABI = [
  // Partner management [TREASURY_ADMIN]
  "function registerPartner(address _partner, string _name)",
  "function removePartner(address _partner)",
  "function approvedPartners(address) view returns (bool)",
  "function frozenAccounts(address) view returns (bool)",
  // Deposit -> DAO vote -> mint
  "function submitDepositProposal(string _referenceId, address _partnerAddress, uint256 _amount, string _corridor, string _bankReference, bytes32 _proofHash)",
  "function voteOnDeposit(string _referenceId, bool _approve, string _comment)",
  "function expireDepositProposal(string _referenceId)",
  "function hasVotedDeposit(string, address) view returns (bool)",
  // Transfer [SETTLEMENT_AGENT]
  "function transfer(string _referenceId, address _to, uint256 _amount)",
  // Withdrawal -> lock -> payout proof -> DAO vote -> burn | release
  "function requestWithdrawal(string _referenceId, uint256 _windowSeconds)",
  "function submitWithdrawalPayoutProof(string _referenceId, string _payoutBankReference, bytes32 _payoutProofHash)",
  "function extendWithdrawalWindow(string _referenceId)",
  "function voteOnWithdrawal(string _referenceId, bool _approve, string _comment)",
  "function expireWithdrawalProposal(string _referenceId)",
  "function withdrawalRound(string) view returns (uint256)",
  "function hasVotedWithdrawal(string, uint256, address) view returns (bool)",
  // Views
  `function getSettlement(string _referenceId) view returns (${SETTLEMENT_TUPLE})`,
  `function getDepositProposal(string _referenceId) view returns (${DEPOSIT_PROPOSAL_TUPLE})`,
  `function getWithdrawalProposal(string _referenceId) view returns (${WITHDRAWAL_PROPOSAL_TUPLE})`,
  "function getOutstandingBalance(address _partner) view returns (uint256)",
  "function kycRegistry() view returns (address)",
  "function daoQuorum() view returns (uint256)",
  "function depositVotingWindow() view returns (uint256)",
  "function withdrawalVotingWindow() view returns (uint256)",
  "function withdrawalExtensionDuration() view returns (uint256)",
  "function maxWithdrawalExtensions() view returns (uint256)",
  "function totalMinted() view returns (uint256)",
  "function totalBurned() view returns (uint256)",
  // RBAC (VittaGemsRBAC / AccessControl)
  "function TREASURY_ADMIN() view returns (bytes32)",
  "function COMPLIANCE_OPERATOR() view returns (bytes32)",
  "function SETTLEMENT_AGENT() view returns (bytes32)",
  "function AUDITOR() view returns (bytes32)",
  "function PARTNER() view returns (bytes32)",
  "function DAO_MEMBER() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function assignRole(bytes32 _role, address _account)",
  // Events
  "event MintCompleted(string indexed referenceId, address indexed partner, uint256 amount, uint256 timestamp)",
  "event TransferSettled(string indexed referenceId, address indexed from, address indexed to, uint256 amount, uint256 timestamp)",
  "event BurnCompleted(string indexed referenceId, address indexed partner, uint256 amount, uint256 timestamp)",
  "event HoldPlaced(string indexed referenceId, address indexed operator, string reason, uint256 timestamp)",
  "event HoldReleased(string indexed referenceId, address indexed operator, uint256 timestamp)",
  "event PartnerRegistered(address indexed partner, string name, uint256 timestamp)",
  "event PartnerRemoved(address indexed partner, uint256 timestamp)",
  "event DepositProposalCreated(string indexed referenceId, address indexed partner, uint256 amount, string corridor, string bankReference, bytes32 proofHash, uint256 expiresAt)",
  "event DepositVoteCast(string indexed referenceId, address indexed voter, bool approve, string comment, uint256 timestamp)",
  "event DepositProposalRejected(string indexed referenceId, uint256 timestamp)",
  "event DepositProposalExpired(string indexed referenceId, uint256 timestamp)",
  "event WithdrawalRequested(string indexed referenceId, address indexed partner, uint256 amount, uint256 expiresAt, uint256 timestamp)",
  "event WithdrawalPayoutProofSubmitted(string indexed referenceId, string payoutBankReference, bytes32 payoutProofHash, uint256 timestamp)",
  "event WithdrawalWindowExtended(string indexed referenceId, uint256 extensionsUsed, uint256 newExpiresAt, uint256 timestamp)",
  "event WithdrawalVoteCast(string indexed referenceId, address indexed voter, bool approve, string comment, uint256 timestamp)",
  "event WithdrawalRejected(string indexed referenceId, uint256 timestamp)",
  "event WithdrawalExpired(string indexed referenceId, uint256 timestamp)",
];

export const KYC_REGISTRY_ABI = [
  "function CLAIM_ISSUER_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function identities(address account) view returns (uint64 validUntil, bytes32 claimsHash)",
  "function isVerified(address account) view returns (bool)",
  "function setIdentity(address account, uint64 validUntil, bytes32 claimsHash)",
  "function revokeIdentity(address account)",
  "event IdentityVerified(address indexed account, address indexed issuer, uint64 validUntil, bytes32 claimsHash)",
  "event IdentityRevoked(address indexed account, address indexed issuer)",
];
