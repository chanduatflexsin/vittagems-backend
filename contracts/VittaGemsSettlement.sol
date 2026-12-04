// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./VittaGemsRBAC.sol";
import "./interfaces/IKYCComplianceRegistry.sol";

/**
 * @title VittaGemsSettlement
 * @notice Core settlement contract for the VittaGems B2B off-chain fiat to on-chain settlement layer.
 *         Supports:
 *           - Deposit -> DAO Member Verification Vote -> On-chain Mint with off-chain proof data
 *           - Permissioned Partner-to-Partner Transfers
 *           - Withdrawal Request -> On-chain Lock -> Off-chain Payout Proof -> DAO Member Verification Vote -> Burn or Release
 *           - Compliance controls (hold, release, freeze, unfreeze, KYC verification)
 */
contract VittaGemsSettlement is VittaGemsRBAC {

    // ── Settlement States ──────────────────────────────
    enum SettlementStatus {
        CREATED,
        PENDING_MINT_APPROVAL,
        MINTED,
        TRANSFERRED,
        PAYOUT_CONFIRMED,
        CLOSED,
        ON_HOLD,
        FROZEN,
        REJECTED
    }

    enum ProposalStatus {
        NONE,
        PENDING,
        APPROVED,
        REJECTED,
        EXPIRED
    }

    // ── Data Structures ────────────────────────────────
    struct Settlement {
        string referenceId;
        address partner;
        uint256 amount;
        SettlementStatus status;
        uint256 createdAt;
        uint256 updatedAt;
        string corridor;
        string bankReference;
        bytes32 proofHash;
    }

    struct DepositProposal {
        string referenceId;
        address partner;
        uint256 amount;
        string corridor;
        string bankReference;
        bytes32 proofHash;
        uint256 approvals;
        uint256 rejections;
        uint256 expiresAt;
        ProposalStatus status;
    }

    struct WithdrawalProposal {
        string referenceId;
        address partner;
        uint256 amount;
        string payoutBankReference;
        bytes32 payoutProofHash;
        bool payoutProofSubmitted;
        uint256 approvals;
        uint256 rejections;
        uint256 expiresAt;
        uint256 extensionsUsed;
        SettlementStatus previousStatus;
        ProposalStatus status;
    }

    // ── State Variables ────────────────────────────────
    mapping(string => Settlement) public settlements;
    mapping(address => uint256) public partnerBalances;
    mapping(address => bool) public frozenAccounts;
    mapping(address => bool) public approvedPartners;

    mapping(string => DepositProposal) public depositProposals;
    mapping(string => mapping(address => bool)) public hasVotedDeposit;

    mapping(string => WithdrawalProposal) public withdrawalProposals;
    mapping(string => uint256) public withdrawalRound;
    mapping(string => mapping(uint256 => mapping(address => bool))) public hasVotedWithdrawal;

    uint256 public totalMinted;
    uint256 public totalBurned;
    uint256 public reserveLimit;

    // Chainlink PoR oracle address (set by treasury)
    address public reserveOracle;
    IKYCComplianceRegistry public kycRegistry;

    // Per-transaction and daily limits
    uint256 public perTransactionLimit;
    uint256 public dailyLimit;
    mapping(uint256 => uint256) public dailyMintedByDay;

    // Multi-sig threshold for large mints
    uint256 public multiSigThreshold;

    // DAO verification configuration
    uint256 public daoQuorum;
    uint256 public depositVotingWindow;
    uint256 public withdrawalVotingWindow;
    uint256 public withdrawalExtensionDuration;
    uint256 public maxWithdrawalExtensions;

    // ── Events ─────────────────────────────────────────
    event MintCompleted(
        string indexed referenceId,
        address indexed partner,
        uint256 amount,
        uint256 timestamp
    );

    event TransferSettled(
        string indexed referenceId,
        address indexed from,
        address indexed to,
        uint256 amount,
        uint256 timestamp
    );

    event BurnCompleted(
        string indexed referenceId,
        address indexed partner,
        uint256 amount,
        uint256 timestamp
    );

    event HoldPlaced(
        string indexed referenceId,
        address indexed operator,
        string reason,
        uint256 timestamp
    );

    event HoldReleased(
        string indexed referenceId,
        address indexed operator,
        uint256 timestamp
    );

    event AccountFrozen(
        address indexed account,
        address indexed operator,
        string reason,
        uint256 timestamp
    );

    event AccountUnfrozen(
        address indexed account,
        address indexed operator,
        uint256 timestamp
    );

    event SettlementReconciled(
        string indexed referenceId,
        uint256 timestamp
    );

    event PartnerRegistered(
        address indexed partner,
        string name,
        uint256 timestamp
    );

    event PartnerRemoved(
        address indexed partner,
        uint256 timestamp
    );

    event ReserveLimitUpdated(
        uint256 oldLimit,
        uint256 newLimit,
        uint256 timestamp
    );

    event KYCRegistryUpdated(address indexed previousRegistry, address indexed newRegistry);

    event DaoConfigUpdated(
        uint256 quorum,
        uint256 depositWindow,
        uint256 withdrawalWindow,
        uint256 extensionDuration,
        uint256 maxExtensions
    );

    event DepositProposalCreated(
        string indexed referenceId,
        address indexed partner,
        uint256 amount,
        string corridor,
        string bankReference,
        bytes32 proofHash,
        uint256 expiresAt
    );

    event DepositVoteCast(
        string indexed referenceId,
        address indexed voter,
        bool approve,
        string comment,
        uint256 timestamp
    );

    event DepositProposalRejected(string indexed referenceId, uint256 timestamp);
    event DepositProposalExpired(string indexed referenceId, uint256 timestamp);

    event WithdrawalRequested(
        string indexed referenceId,
        address indexed partner,
        uint256 amount,
        uint256 expiresAt,
        uint256 timestamp
    );

    event WithdrawalPayoutProofSubmitted(
        string indexed referenceId,
        string payoutBankReference,
        bytes32 payoutProofHash,
        uint256 timestamp
    );

    event WithdrawalWindowExtended(
        string indexed referenceId,
        uint256 extensionsUsed,
        uint256 newExpiresAt,
        uint256 timestamp
    );

    event WithdrawalVoteCast(
        string indexed referenceId,
        address indexed voter,
        bool approve,
        string comment,
        uint256 timestamp
    );

    event WithdrawalRejected(string indexed referenceId, uint256 timestamp);
    event WithdrawalExpired(string indexed referenceId, uint256 timestamp);

    // ── Modifiers ──────────────────────────────────────
    modifier notFrozen(address _account) {
        require(!frozenAccounts[_account], "Account is frozen");
        _;
    }

    modifier onlyApprovedPartner(address _partner) {
        require(approvedPartners[_partner], "Not an approved partner");
        _;
    }

    modifier kycVerified(address _account) {
        require(address(kycRegistry) != address(0), "KYC registry not configured");
        require(kycRegistry.isVerified(_account), "KYC verification required");
        _;
    }

    modifier onlyAuthorizedForPartner(address _partner) {
        require(
            hasRole(TREASURY_ADMIN, msg.sender) ||
                hasRole(SETTLEMENT_AGENT, msg.sender) ||
                (hasRole(PARTNER, msg.sender) && msg.sender == _partner),
            "Not authorized"
        );
        _;
    }

    // ── Constructor ────────────────────────────────────
    constructor(
        uint256 _reserveLimit,
        uint256 _perTransactionLimit,
        uint256 _dailyLimit,
        uint256 _multiSigThreshold
    ) {
        reserveLimit = _reserveLimit;
        perTransactionLimit = _perTransactionLimit;
        dailyLimit = _dailyLimit;
        multiSigThreshold = _multiSigThreshold;

        // Default DAO verification parameters (matching VittaGems-Service.md)
        daoQuorum = 2;
        depositVotingWindow = 60 minutes;
        withdrawalVotingWindow = 60 minutes;
        withdrawalExtensionDuration = 30 minutes;
        maxWithdrawalExtensions = 3;

        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(TREASURY_ADMIN, msg.sender);
    }

    // ── Partner Management ─────────────────────────────

    function registerPartner(address _partner, string calldata _name)
        external
        onlyRole(TREASURY_ADMIN)
    {
        approvedPartners[_partner] = true;
        _grantRole(PARTNER, _partner);
        emit PartnerRegistered(_partner, _name, block.timestamp);
    }

    function removePartner(address _partner)
        external
        onlyRole(TREASURY_ADMIN)
    {
        approvedPartners[_partner] = false;
        _revokeRole(PARTNER, _partner);
        emit PartnerRemoved(_partner, block.timestamp);
    }

    // ── 01. DAO-Verified Deposit -> Mint ───────────────

    /**
     * @notice Submit an off-chain fiat deposit with bank reference and proof hash
     *         for DAO member verification before minting on-chain.
     */
    function submitDepositProposal(
        string calldata _referenceId,
        address _partnerAddress,
        uint256 _amount,
        string calldata _corridor,
        string calldata _bankReference,
        bytes32 _proofHash
    )
        external
        onlyAuthorizedForPartner(_partnerAddress)
        notFrozen(_partnerAddress)
        onlyApprovedPartner(_partnerAddress)
        kycVerified(_partnerAddress)
    {
        require(bytes(_referenceId).length > 0, "Reference ID required");
        require(bytes(_bankReference).length > 0, "Bank reference required");
        require(_proofHash != bytes32(0), "Proof hash required");
        require(_amount > 0, "Amount must be positive");
        require(settlements[_referenceId].createdAt == 0, "Reference ID already exists");
        require(depositProposals[_referenceId].status == ProposalStatus.NONE, "Proposal already exists");

        _checkMintLimits(_amount);

        uint256 expiresAt = block.timestamp + depositVotingWindow;

        settlements[_referenceId] = Settlement({
            referenceId: _referenceId,
            partner: _partnerAddress,
            amount: _amount,
            status: SettlementStatus.PENDING_MINT_APPROVAL,
            createdAt: block.timestamp,
            updatedAt: block.timestamp,
            corridor: _corridor,
            bankReference: _bankReference,
            proofHash: _proofHash
        });

        depositProposals[_referenceId] = DepositProposal({
            referenceId: _referenceId,
            partner: _partnerAddress,
            amount: _amount,
            corridor: _corridor,
            bankReference: _bankReference,
            proofHash: _proofHash,
            approvals: 0,
            rejections: 0,
            expiresAt: expiresAt,
            status: ProposalStatus.PENDING
        });

        emit DepositProposalCreated(
            _referenceId,
            _partnerAddress,
            _amount,
            _corridor,
            _bankReference,
            _proofHash,
            expiresAt
        );
    }

    /**
     * @notice DAO member votes on a pending deposit proposal.
     *         Once approvals reach daoQuorum, tokens are minted on-chain.
     *         Once rejections reach daoQuorum, the proposal is rejected.
     */
    function voteOnDeposit(
        string calldata _referenceId,
        bool _approve,
        string calldata _comment
    ) external onlyRole(DAO_MEMBER) {
        DepositProposal storage p = depositProposals[_referenceId];
        require(p.status == ProposalStatus.PENDING, "Deposit proposal not pending");
        require(block.timestamp <= p.expiresAt, "Deposit proposal expired");
        require(!hasVotedDeposit[_referenceId][msg.sender], "Already voted");

        if (!_approve) {
            require(bytes(_comment).length > 0, "Rejection comment required");
        }

        hasVotedDeposit[_referenceId][msg.sender] = true;

        if (_approve) {
            p.approvals += 1;
        } else {
            p.rejections += 1;
        }

        emit DepositVoteCast(_referenceId, msg.sender, _approve, _comment, block.timestamp);

        if (p.approvals >= daoQuorum) {
            p.status = ProposalStatus.APPROVED;
            require(!frozenAccounts[p.partner], "Account is frozen");
            require(approvedPartners[p.partner], "Not an approved partner");
            require(address(kycRegistry) != address(0) && kycRegistry.isVerified(p.partner), "KYC verification required");

            _executeMint(
                _referenceId,
                p.partner,
                p.amount,
                p.corridor,
                p.bankReference,
                p.proofHash
            );
        } else if (p.rejections >= daoQuorum) {
            p.status = ProposalStatus.REJECTED;
            settlements[_referenceId].status = SettlementStatus.REJECTED;
            settlements[_referenceId].updatedAt = block.timestamp;
            emit DepositProposalRejected(_referenceId, block.timestamp);
        }
    }

    /**
     * @notice Marks an expired deposit proposal as EXPIRED and rejects the settlement.
     */
    function expireDepositProposal(string calldata _referenceId) external {
        DepositProposal storage p = depositProposals[_referenceId];
        require(p.status == ProposalStatus.PENDING, "Deposit proposal not pending");
        require(block.timestamp > p.expiresAt, "Deposit proposal not yet expired");

        p.status = ProposalStatus.EXPIRED;
        settlements[_referenceId].status = SettlementStatus.REJECTED;
        settlements[_referenceId].updatedAt = block.timestamp;

        emit DepositProposalExpired(_referenceId, block.timestamp);
    }

    /**
     * @notice Direct treasury minting (preserved for treasury admin / non-DAO mode).
     */
    function mintWithTreasuryApproval(
        uint256 _amount,
        address _partnerAddress,
        string calldata _referenceId,
        string calldata _corridor
    )
        external
        onlyRole(TREASURY_ADMIN)
        notFrozen(_partnerAddress)
        onlyApprovedPartner(_partnerAddress)
        kycVerified(_partnerAddress)
    {
        require(_amount > 0, "Amount must be positive");
        require(settlements[_referenceId].createdAt == 0, "Reference ID already exists");

        _executeMint(_referenceId, _partnerAddress, _amount, _corridor, "", bytes32(0));
    }

    // ── 02. Permissioned Transfer ──────────────────────

    function transfer(
        string calldata _referenceId,
        address _to,
        uint256 _amount
    )
        external
        onlyRole(SETTLEMENT_AGENT)
        notFrozen(_to)
        onlyApprovedPartner(_to)
    {
        Settlement storage s = settlements[_referenceId];
        require(s.status == SettlementStatus.MINTED, "Invalid settlement status");
        require(s.amount == _amount, "Amount mismatch");
        require(address(kycRegistry) != address(0), "KYC registry not configured");
        require(!frozenAccounts[s.partner], "Account is frozen");
        require(kycRegistry.isVerified(s.partner), "KYC verification required");
        require(kycRegistry.isVerified(_to), "KYC verification required");

        address from = s.partner;
        partnerBalances[s.partner] -= _amount;
        partnerBalances[_to] += _amount;

        s.partner = _to;
        s.status = SettlementStatus.TRANSFERRED;
        s.updatedAt = block.timestamp;

        emit TransferSettled(_referenceId, from, _to, _amount, block.timestamp);
    }

    // ── 03. DAO-Verified Withdrawal -> Burn or Release ─

    /**
     * @notice Request withdrawal of a settlement. Locks the settlement on-chain (ON_HOLD)
     *         until off-chain fiat payout is proven and verified by DAO members.
     * @param _windowSeconds Optional custom window (60s..1440m), or 0 for default.
     */
    function requestWithdrawal(
        string calldata _referenceId,
        uint256 _windowSeconds
    ) external {
        Settlement storage s = settlements[_referenceId];
        require(s.createdAt != 0, "Settlement not found");
        require(
            hasRole(TREASURY_ADMIN, msg.sender) ||
                hasRole(SETTLEMENT_AGENT, msg.sender) ||
                (hasRole(PARTNER, msg.sender) && msg.sender == s.partner),
            "Not authorized"
        );
        require(!frozenAccounts[s.partner], "Account is frozen");
        require(
            s.status == SettlementStatus.MINTED || s.status == SettlementStatus.TRANSFERRED,
            "Invalid settlement status for withdrawal"
        );

        WithdrawalProposal storage existing = withdrawalProposals[_referenceId];
        require(existing.status != ProposalStatus.PENDING, "Withdrawal already pending");

        uint256 window = _windowSeconds == 0 ? withdrawalVotingWindow : _windowSeconds;
        require(window >= 60 && window <= 1440 minutes, "Invalid window duration");

        SettlementStatus prevStatus = s.status;
        s.status = SettlementStatus.ON_HOLD;
        s.updatedAt = block.timestamp;

        withdrawalRound[_referenceId] += 1;
        uint256 expiresAt = block.timestamp + window;

        withdrawalProposals[_referenceId] = WithdrawalProposal({
            referenceId: _referenceId,
            partner: s.partner,
            amount: s.amount,
            payoutBankReference: "",
            payoutProofHash: bytes32(0),
            payoutProofSubmitted: false,
            approvals: 0,
            rejections: 0,
            expiresAt: expiresAt,
            extensionsUsed: 0,
            previousStatus: prevStatus,
            status: ProposalStatus.PENDING
        });

        emit HoldPlaced(_referenceId, msg.sender, "Withdrawal requested", block.timestamp);
        emit WithdrawalRequested(_referenceId, s.partner, s.amount, expiresAt, block.timestamp);
    }

    /**
     * @notice Submit off-chain fiat payout proof (UTR and document hash) for a pending withdrawal.
     *         DAO members cannot vote until payout proof is submitted.
     */
    function submitWithdrawalPayoutProof(
        string calldata _referenceId,
        string calldata _payoutBankReference,
        bytes32 _payoutProofHash
    ) external {
        WithdrawalProposal storage p = withdrawalProposals[_referenceId];
        require(p.status == ProposalStatus.PENDING, "Withdrawal not pending");
        require(block.timestamp <= p.expiresAt, "Withdrawal window expired");
        require(
            hasRole(TREASURY_ADMIN, msg.sender) ||
                hasRole(SETTLEMENT_AGENT, msg.sender) ||
                (hasRole(PARTNER, msg.sender) && msg.sender == p.partner),
            "Not authorized"
        );
        require(bytes(_payoutBankReference).length > 0, "Payout bank reference required");
        require(_payoutProofHash != bytes32(0), "Payout proof hash required");

        p.payoutBankReference = _payoutBankReference;
        p.payoutProofHash = _payoutProofHash;
        p.payoutProofSubmitted = true;

        emit WithdrawalPayoutProofSubmitted(
            _referenceId,
            _payoutBankReference,
            _payoutProofHash,
            block.timestamp
        );
    }

    /**
     * @notice Extend the withdrawal verification window for slow bank transfers.
     */
    function extendWithdrawalWindow(string calldata _referenceId) external {
        WithdrawalProposal storage p = withdrawalProposals[_referenceId];
        require(p.status == ProposalStatus.PENDING, "Withdrawal not pending");
        require(
            hasRole(TREASURY_ADMIN, msg.sender) ||
                hasRole(SETTLEMENT_AGENT, msg.sender) ||
                (hasRole(PARTNER, msg.sender) && msg.sender == p.partner),
            "Not authorized"
        );
        require(p.extensionsUsed < maxWithdrawalExtensions, "Max extensions reached");

        p.extensionsUsed += 1;
        p.expiresAt += withdrawalExtensionDuration;

        emit WithdrawalWindowExtended(_referenceId, p.extensionsUsed, p.expiresAt, block.timestamp);
    }

    /**
     * @notice DAO member votes to verify off-chain payout happened.
     *         If approvals reach daoQuorum: lifts lock and burns settlement on-chain.
     *         If rejections reach daoQuorum: lifts lock and releases funds back to partner.
     */
    function voteOnWithdrawal(
        string calldata _referenceId,
        bool _approve,
        string calldata _comment
    ) external onlyRole(DAO_MEMBER) {
        WithdrawalProposal storage p = withdrawalProposals[_referenceId];
        require(p.status == ProposalStatus.PENDING, "Withdrawal not pending");
        require(block.timestamp <= p.expiresAt, "Withdrawal window expired");
        require(p.payoutProofSubmitted, "Payout proof not submitted");

        uint256 round = withdrawalRound[_referenceId];
        require(!hasVotedWithdrawal[_referenceId][round][msg.sender], "Already voted");

        if (!_approve) {
            require(bytes(_comment).length > 0, "Rejection comment required");
        }

        hasVotedWithdrawal[_referenceId][round][msg.sender] = true;

        if (_approve) {
            p.approvals += 1;
        } else {
            p.rejections += 1;
        }

        emit WithdrawalVoteCast(_referenceId, msg.sender, _approve, _comment, block.timestamp);

        if (p.approvals >= daoQuorum) {
            p.status = ProposalStatus.APPROVED;
            emit HoldReleased(_referenceId, msg.sender, block.timestamp);
            _executeBurn(_referenceId);
        } else if (p.rejections >= daoQuorum) {
            p.status = ProposalStatus.REJECTED;
            settlements[_referenceId].status = p.previousStatus;
            settlements[_referenceId].updatedAt = block.timestamp;
            emit HoldReleased(_referenceId, msg.sender, block.timestamp);
            emit WithdrawalRejected(_referenceId, block.timestamp);
        }
    }

    /**
     * @notice Releases locked funds back to the partner if the withdrawal window expired.
     */
    function expireWithdrawalProposal(string calldata _referenceId) external {
        WithdrawalProposal storage p = withdrawalProposals[_referenceId];
        require(p.status == ProposalStatus.PENDING, "Withdrawal not pending");
        require(block.timestamp > p.expiresAt, "Withdrawal window not yet expired");

        p.status = ProposalStatus.EXPIRED;
        settlements[_referenceId].status = p.previousStatus;
        settlements[_referenceId].updatedAt = block.timestamp;

        emit HoldReleased(_referenceId, msg.sender, block.timestamp);
        emit WithdrawalExpired(_referenceId, block.timestamp);
    }

    /**
     * @notice Direct burn after transfer/reconcile (preserved for settlement agent / non-DAO mode).
     */
    function burn(string calldata _referenceId)
        external
        onlyRole(SETTLEMENT_AGENT)
    {
        Settlement storage s = settlements[_referenceId];
        require(
            s.status == SettlementStatus.TRANSFERRED ||
                s.status == SettlementStatus.PAYOUT_CONFIRMED,
            "Cannot burn in current status"
        );

        _executeBurn(_referenceId);
    }

    // ── 04. Hold, Freeze, Release ──────────────────────

    function hold(string calldata _referenceId, string calldata _reason)
        external
        onlyRole(COMPLIANCE_OPERATOR)
    {
        Settlement storage s = settlements[_referenceId];
        require(s.createdAt != 0, "Settlement not found");
        require(s.status != SettlementStatus.CLOSED, "Settlement already closed");

        s.status = SettlementStatus.ON_HOLD;
        s.updatedAt = block.timestamp;

        emit HoldPlaced(_referenceId, msg.sender, _reason, block.timestamp);
    }

    function release(string calldata _referenceId)
        external
        onlyRole(COMPLIANCE_OPERATOR)
    {
        Settlement storage s = settlements[_referenceId];
        require(s.status == SettlementStatus.ON_HOLD, "Not on hold");

        s.status = SettlementStatus.MINTED;
        s.updatedAt = block.timestamp;

        emit HoldReleased(_referenceId, msg.sender, block.timestamp);
    }

    function freeze(address _account, string calldata _reason)
        external
        onlyRole(COMPLIANCE_OPERATOR)
    {
        frozenAccounts[_account] = true;
        emit AccountFrozen(_account, msg.sender, _reason, block.timestamp);
    }

    function unfreeze(address _account)
        external
        onlyRole(COMPLIANCE_OPERATOR)
    {
        frozenAccounts[_account] = false;
        emit AccountUnfrozen(_account, msg.sender, block.timestamp);
    }

    // ── 05. Reconciliation ─────────────────────────────

    function reconcile(string calldata _referenceId)
        external
        onlyRole(SETTLEMENT_AGENT)
    {
        Settlement storage s = settlements[_referenceId];
        require(
            s.status == SettlementStatus.TRANSFERRED,
            "Cannot reconcile in current status"
        );

        s.status = SettlementStatus.PAYOUT_CONFIRMED;
        s.updatedAt = block.timestamp;

        emit SettlementReconciled(_referenceId, block.timestamp);
    }

    // ── Internal Helpers ───────────────────────────────

    function _checkMintLimits(uint256 _amount) internal view {
        require(_amount <= perTransactionLimit, "Exceeds per-transaction limit");

        uint256 today = block.timestamp / 1 days;
        require(
            dailyMintedByDay[today] + _amount <= dailyLimit,
            "Exceeds daily mint limit"
        );

        require(
            totalMinted + _amount <= reserveLimit,
            "Insufficient reserve coverage"
        );
    }

    function _executeMint(
        string memory _referenceId,
        address _partnerAddress,
        uint256 _amount,
        string memory _corridor,
        string memory _bankReference,
        bytes32 _proofHash
    ) internal {
        _checkMintLimits(_amount);

        uint256 today = block.timestamp / 1 days;
        totalMinted += _amount;
        dailyMintedByDay[today] += _amount;
        partnerBalances[_partnerAddress] += _amount;

        Settlement storage s = settlements[_referenceId];
        if (s.createdAt == 0) {
            settlements[_referenceId] = Settlement({
                referenceId: _referenceId,
                partner: _partnerAddress,
                amount: _amount,
                status: SettlementStatus.MINTED,
                createdAt: block.timestamp,
                updatedAt: block.timestamp,
                corridor: _corridor,
                bankReference: _bankReference,
                proofHash: _proofHash
            });
        } else {
            s.status = SettlementStatus.MINTED;
            s.updatedAt = block.timestamp;
        }

        emit MintCompleted(_referenceId, _partnerAddress, _amount, block.timestamp);
    }

    function _executeBurn(string memory _referenceId) internal {
        Settlement storage s = settlements[_referenceId];
        partnerBalances[s.partner] -= s.amount;
        totalBurned += s.amount;

        s.status = SettlementStatus.CLOSED;
        s.updatedAt = block.timestamp;

        emit BurnCompleted(_referenceId, s.partner, s.amount, block.timestamp);
    }

    // ── View Functions ─────────────────────────────────

    function getOutstandingBalance(address _partner)
        external
        view
        returns (uint256)
    {
        return partnerBalances[_partner];
    }

    function getSettlement(string calldata _referenceId)
        external
        view
        returns (Settlement memory)
    {
        return settlements[_referenceId];
    }

    function getDepositProposal(string calldata _referenceId)
        external
        view
        returns (DepositProposal memory)
    {
        return depositProposals[_referenceId];
    }

    function getWithdrawalProposal(string calldata _referenceId)
        external
        view
        returns (WithdrawalProposal memory)
    {
        return withdrawalProposals[_referenceId];
    }

    function getNetCirculation() external view returns (uint256) {
        return totalMinted - totalBurned;
    }

    function getCurrentDay() external view returns (uint256) {
        return block.timestamp / 1 days;
    }

    function getDailyMinted(uint256 _day) external view returns (uint256) {
        return dailyMintedByDay[_day];
    }

    // ── Treasury Admin Functions ───────────────────────

    function setReserveLimit(uint256 _newLimit)
        external
        onlyRole(TREASURY_ADMIN)
    {
        uint256 oldLimit = reserveLimit;
        reserveLimit = _newLimit;
        emit ReserveLimitUpdated(oldLimit, _newLimit, block.timestamp);
    }

    function setPerTransactionLimit(uint256 _limit)
        external
        onlyRole(TREASURY_ADMIN)
    {
        perTransactionLimit = _limit;
    }

    function setDailyLimit(uint256 _limit)
        external
        onlyRole(TREASURY_ADMIN)
    {
        dailyLimit = _limit;
    }

    function setReserveOracle(address _oracle)
        external
        onlyRole(TREASURY_ADMIN)
    {
        reserveOracle = _oracle;
    }

    function setKYCRegistry(address _registry)
        external
        onlyRole(TREASURY_ADMIN)
    {
        require(_registry.code.length != 0, "Invalid KYC registry");
        address previousRegistry = address(kycRegistry);
        kycRegistry = IKYCComplianceRegistry(_registry);
        emit KYCRegistryUpdated(previousRegistry, _registry);
    }

    function setDaoConfig(
        uint256 _quorum,
        uint256 _depositWindow,
        uint256 _withdrawalWindow,
        uint256 _extensionDuration,
        uint256 _maxExtensions
    ) external onlyRole(TREASURY_ADMIN) {
        require(_quorum > 0, "Quorum must be positive");
        require(_depositWindow > 0, "Deposit window must be positive");
        require(_withdrawalWindow > 0, "Withdrawal window must be positive");

        daoQuorum = _quorum;
        depositVotingWindow = _depositWindow;
        withdrawalVotingWindow = _withdrawalWindow;
        withdrawalExtensionDuration = _extensionDuration;
        maxWithdrawalExtensions = _maxExtensions;

        emit DaoConfigUpdated(
            _quorum,
            _depositWindow,
            _withdrawalWindow,
            _extensionDuration,
            _maxExtensions
        );
    }
}
