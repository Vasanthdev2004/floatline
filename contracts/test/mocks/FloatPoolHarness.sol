// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {FloatPool} from "../../src/FloatPool.sol";

/// @dev Test-only harness that can seed an Agent ID's credit history, so the rate and limit
///      curves can be exercised without running dozens of jobs. Never deployed.
contract FloatPoolHarness is FloatPool {
    constructor(address asset_, address registry_, address admin_) FloatPool(asset_, registry_, admin_) {}

    function setHistory(uint256 agentId, uint32 accepted, uint32 writtenOff, uint256 lostPrincipal) external {
        acceptedJobs[agentId] = accepted;
        writtenOffJobs[agentId] = writtenOff;
        writtenOffPrincipal[agentId] = lostPrincipal;
    }
}
