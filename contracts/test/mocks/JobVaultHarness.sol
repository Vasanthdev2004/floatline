// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {JobVault} from "../../src/JobVault.sol";

/// @dev Test-only harness that can seed an Agent ID's credit history, so the rate and limit
///      curves can be exercised without running dozens of jobs. Never deployed.
contract JobVaultHarness is JobVault {
    constructor(address asset_, address registry_, address admin_) JobVault(asset_, registry_, admin_) {}

    /// Every seeded write-off counts as a penalty too (a write-off of at least 1 USDT).
    function setHistory(uint256 agentId, uint32 accepted, uint32 writtenOff, uint256 lostPrincipal) external {
        _setHistory(agentId, accepted, writtenOff, writtenOff, lostPrincipal);
    }

    /// Seeds the write-off count and the penalty count separately.
    function setHistory(uint256 agentId, uint32 accepted, uint32 writtenOff, uint32 penalties, uint256 lostPrincipal)
        external
    {
        _setHistory(agentId, accepted, writtenOff, penalties, lostPrincipal);
    }

    function _setHistory(uint256 agentId, uint32 accepted, uint32 writtenOff, uint32 penalties, uint256 lostPrincipal)
        private
    {
        acceptedJobs[agentId] = accepted;
        writtenOffJobs[agentId] = writtenOff;
        penaltyJobs[agentId] = penalties;
        writtenOffPrincipal[agentId] = lostPrincipal;
    }
}
