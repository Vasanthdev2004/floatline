// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IAgentIdRegistry} from "./interfaces.sol";

/// @title AgentIdGate — the identity check JobVault inherits
/// @notice An Agent ID is the key for everything Floatline records about a party. The ID is
///         keccak256 of the raw handle, which is also the registry's ERC-721 token ID.
/// @dev Among state-changing calls, the live registry is read only where NEW risk is taken on
///      (JobVault.createJob, JobVault.fund, JobVault.postJob, JobVault.claimJob,
///      JobVault.requestAdvance and JobVault.releaseAdvance). Settlement, refunds, disputes,
///      declines and withdrawn asks never read it, so a registry outage cannot trap funds. The
///      read-only views agentIdOf and creditOf also read it.
abstract contract AgentIdGate {
    IAgentIdRegistry public immutable registry;

    error AgentIdRequired(address account);
    error RegistryUnavailable();

    constructor(address registry_) {
        // A registry with no code would make every try/catch below revert uncaught.
        if (registry_.code.length == 0) revert RegistryUnavailable();
        registry = IAgentIdRegistry(registry_);
    }

    /// @dev Reverts AgentIdRequired(account) when the account holds no Agent ID, and
    ///      RegistryUnavailable() when the registry call itself fails. The balance is read first
    ///      so a non-holder always gets AgentIdRequired, whatever handleOf does for them.
    function _requireAgentId(address account) internal view returns (uint256 id) {
        uint256 balance;
        try registry.balanceOf(account) returns (uint256 b) {
            balance = b;
        } catch {
            revert RegistryUnavailable();
        }
        if (balance == 0) revert AgentIdRequired(account);

        string memory handle;
        try registry.handleOf(account) returns (string memory h) {
            handle = h;
        } catch {
            revert RegistryUnavailable();
        }
        if (bytes(handle).length == 0) revert AgentIdRequired(account);
        return uint256(keccak256(bytes(handle)));
    }

    /// @notice The account's Agent ID, or 0 if it holds none or the registry call reverts.
    /// @dev A registry reply that does not decode (not a uint256 or a string) makes this view
    ///      revert: try/catch does not catch a decoding failure. The registry is a fixed, known
    ///      contract; SECURITY.md notes this.
    function agentIdOf(address account) public view returns (uint256) {
        try registry.balanceOf(account) returns (uint256 b) {
            if (b == 0) return 0;
        } catch {
            return 0;
        }
        try registry.handleOf(account) returns (string memory h) {
            if (bytes(h).length == 0) return 0;
            return uint256(keccak256(bytes(h)));
        } catch {
            return 0;
        }
    }
}
