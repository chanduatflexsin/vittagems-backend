// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "./interfaces/IKYCComplianceRegistry.sol";

/**
 * @notice ERC-3643-aligned attestation registry. KYC evidence stays off-chain.
 */
contract KYCComplianceRegistry is AccessControl, IKYCComplianceRegistry {
    bytes32 public constant CLAIM_ISSUER_ROLE = keccak256("CLAIM_ISSUER_ROLE");

    struct Identity {
        uint64 validUntil;
        bytes32 claimsHash;
    }

    mapping(address account => Identity identity) public identities;

    event IdentityVerified(
        address indexed account,
        address indexed issuer,
        uint64 validUntil,
        bytes32 claimsHash
    );
    event IdentityRevoked(address indexed account, address indexed issuer);

    error InvalidAccount();
    error InvalidAttestation();

    constructor() {
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
    }

    function setIdentity(
        address account,
        uint64 validUntil,
        bytes32 claimsHash
    ) external onlyRole(CLAIM_ISSUER_ROLE) {
        if (account == address(0)) revert InvalidAccount();
        if (validUntil <= block.timestamp || claimsHash == bytes32(0)) {
            revert InvalidAttestation();
        }

        identities[account] = Identity({
            validUntil: validUntil,
            claimsHash: claimsHash
        });

        emit IdentityVerified(account, msg.sender, validUntil, claimsHash);
    }

    function revokeIdentity(address account) external onlyRole(CLAIM_ISSUER_ROLE) {
        if (account == address(0)) revert InvalidAccount();

        delete identities[account];
        emit IdentityRevoked(account, msg.sender);
    }

    function isVerified(address account) external view override returns (bool) {
        Identity storage identity = identities[account];
        return identity.claimsHash != bytes32(0) && identity.validUntil > block.timestamp;
    }
}
