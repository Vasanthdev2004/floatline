// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";

/// Every path that takes money OUT must stay open when new risk is stopped: with both
/// contracts paused, with the registry reverting, and with the parties' Agent IDs gone.
contract ExitsTest is Base {
    bytes32 delivered;   // advance drawn, delivered
    bytes32 delivered2;  // advance drawn, delivered (for finalize)
    bytes32 delivered3;  // advance drawn, delivered (for dispute)
    bytes32 inProgress;  // advance drawn, started
    bytes32 funded;      // funded only
    bytes32 created;     // never funded

    function setUp() public override {
        super.setUp();
        delivered = _funded(OP, CUST, 3e18);
        _draw(delivered);
        _deliver(delivered);

        delivered2 = _funded(OP2, CUST, 3e18);
        _draw(delivered2);
        _deliver(delivered2);

        delivered3 = _funded(CUST3, CUST2, 3e18);
        _draw(delivered3);
        _deliver(delivered3);

        inProgress = _funded(CUST2, CUST3, 3e18);
        _draw(inProgress);
        vm.prank(CUST2);
        vault.startWork(inProgress);

        funded = _funded(OP, CUST2, 3e18);
        created = _create(OP2, CUST2, 3e18, 3e18);

        // Stop everything and take the registry away.
        vm.startPrank(SAFE);
        vault.setPaused(true);
        pool.setPaused(true);
        vm.stopPrank();
        registry.setBroken(true);
    }

    function test_newRisk_isBlocked() public {
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(uint256(99)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));

        vm.prank(CUST2);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.fund(created);

        vm.prank(OP);
        vm.expectRevert(FloatPool.EnforcedPause.selector);
        pool.requestAdvance(funded);

        vm.prank(SAFE);
        vm.expectRevert(FloatPool.EnforcedPause.selector);
        pool.deposit(1e18, SAFE);
    }

    function test_unpausedButRegistryDown_newRiskStillBlocked() public {
        vm.startPrank(SAFE);
        vault.setPaused(false);
        pool.setPaused(false);
        vm.stopPrank();

        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.createJob(bytes32(uint256(99)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.prank(CUST2);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.fund(created);
        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        pool.requestAdvance(funded);
    }

    function test_accept_settles() public {
        vm.prank(CUST);
        vault.acceptDelivery(delivered);
        assertEq(uint8(vault.jobStatus(delivered)), uint8(JobVault.JobStatus.Accepted));
        assertEq(usdt.balanceOf(OP), 2.97e18);
        // Credit is recorded from the snapshot; no registry read is needed.
        assertEq(pool.acceptedJobs(_id("alice")), 1);
    }

    function test_finalize_settles() public {
        vm.warp(block.timestamp + 3 days);
        vm.prank(OP2);
        vault.finalizeDelivery(delivered2);
        assertEq(uint8(vault.jobStatus(delivered2)), uint8(JobVault.JobStatus.Accepted));
        assertEq(usdt.balanceOf(OP2), 2.97e18);
    }

    function test_dispute_thenResolveEitherWay() public {
        vm.prank(CUST2);
        vault.dispute(delivered3);
        assertTrue(vault.disputed(delivered3));
        uint256 before = usdt.balanceOf(CUST2);
        vm.prank(SAFE);
        vault.resolveDispute(delivered3, true);
        assertEq(usdt.balanceOf(CUST2) - before, 3e18);
        assertEq(pool.writtenOffJobs(_id("erin")), 1);

        vm.prank(CUST);
        vault.dispute(delivered);
        vm.prank(SAFE);
        vault.resolveDispute(delivered, false);
        assertEq(uint8(vault.jobStatus(delivered)), uint8(JobVault.JobStatus.Accepted));
    }

    function test_operatorRefund_works() public {
        uint256 before3 = usdt.balanceOf(CUST3);
        vm.prank(CUST2);
        vault.refund(inProgress);
        assertEq(usdt.balanceOf(CUST3) - before3, 3e18);
        assertEq(pool.writtenOffJobs(_id("dave")), 1);

        uint256 before2 = usdt.balanceOf(CUST2);
        vm.prank(OP);
        vault.refund(funded);
        assertEq(usdt.balanceOf(CUST2) - before2, 3e18);
    }

    function test_timeoutRefund_works() public {
        vm.warp(block.timestamp + 1 days);
        uint256 before3 = usdt.balanceOf(CUST3);
        vm.prank(CUST3);
        vault.refund(inProgress);
        assertEq(usdt.balanceOf(CUST3) - before3, 3e18);

        uint256 before2 = usdt.balanceOf(CUST2);
        vm.prank(SAFE);
        vault.refund(funded);
        assertEq(usdt.balanceOf(CUST2) - before2, 3e18);
    }

    function test_cancel_works() public {
        vm.prank(CUST2);
        vault.cancel(created);
        assertEq(uint8(vault.jobStatus(created)), uint8(JobVault.JobStatus.Cancelled));
    }

    function test_withdraw_works() public {
        // 100 seeded, four advances of 1.50 out: 94 idle.
        vm.prank(SAFE);
        pool.withdraw(94e18, SAFE, SAFE);
        assertEq(usdt.balanceOf(SAFE), 94e18);

        vm.prank(SAFE);
        vm.expectRevert(FloatPool.InsufficientLiquidity.selector);
        pool.withdraw(1, SAFE, SAFE);
    }

    function test_workContinues_startRecordDeliver() public {
        vm.startPrank(OP);
        vault.startWork(funded);
        vault.recordExpense(funded, 0.1e18, keccak256("r"));
        vault.submitDelivery(funded, keccak256("d"));
        vm.stopPrank();
        vm.prank(CUST2);
        vault.acceptDelivery(funded);
        assertEq(usdt.balanceOf(OP), 1.5e18 + 3e18);
    }

    /// Everything unwinds and the books close exactly.
    function test_fullUnwind_leavesNothingStranded() public {
        vm.prank(CUST);
        vault.acceptDelivery(delivered);
        vm.prank(CUST);
        vault.acceptDelivery(delivered2);
        vm.prank(CUST2);
        vault.acceptDelivery(delivered3);
        vm.prank(CUST2);
        vault.refund(inProgress);
        vm.prank(OP);
        vault.refund(funded);

        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(pool.totalOutstanding(), 0);

        uint256 assets = pool.totalAssets();
        vm.prank(SAFE);
        pool.withdraw(assets, SAFE, SAFE);
        assertEq(pool.totalShares(), 0);
        // Only the reserve is left in the pool.
        assertEq(usdt.balanceOf(address(pool)), pool.reserve());
    }
}
