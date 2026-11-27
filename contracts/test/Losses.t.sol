// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";

contract LossesTest is Base {
    event CustomerSideWriteOffRecorded(bytes32 indexed jobId, uint256 indexed customerId, uint256 principal);
    event RateChanged(uint256 indexed agentId, uint16 newRateBps);

    uint256 alice;
    uint256 carol;

    function setUp() public override {
        super.setUp();
        alice = _id("alice");
        carol = _id("carol");
    }

    function _assertOneWriteOff(bytes32 id, uint256 principal) internal view {
        assertEq(pool.writtenOffJobs(alice), 1);
        assertEq(pool.writtenOffPrincipal(alice), principal);
        assertEq(pool.customerSideWriteOffJobs(carol), 1);
        assertEq(pool.customerSideWriteOffPrincipal(carol), principal);
        assertEq(pool.totalWrittenOff(), principal);
        assertEq(pool.totalOutstanding(), 0);
        assertEq(pool.idOutstanding(alice), 0);
        assertEq(pool.advanceRate(alice), 3500);
        (,,,,, FloatPool.AdvanceStatus st,,) = pool.advances(id);
        assertEq(uint8(st), uint8(FloatPool.AdvanceStatus.WrittenOff));
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.Refunded));
        assertEq(vault.totalEscrowed(), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    function test_operatorRefund_writesOffOnce_againstBothIds() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);

        vm.expectEmit(true, true, false, true, address(pool));
        emit CustomerSideWriteOffRecorded(id, carol, 1.5e18);
        vm.expectEmit(true, false, false, true, address(pool));
        emit RateChanged(alice, 3500);
        vm.prank(OP);
        vault.refund(id);

        _assertOneWriteOff(id, 1.5e18);
        assertEq(usdt.balanceOf(CUST), 3e18);  // customer made whole in full
        assertEq(usdt.balanceOf(OP), 1.5e18);  // the operator keeps the advance; the pool took the loss
        assertEq(pool.totalAssets(), SEED - 1.5e18);

        // A terminal job cannot be refunded or written off again.
        vm.prank(OP);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);
    }

    function test_timeoutRefund_byCustomer_writesOffOnce() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        vm.prank(OP);
        vault.startWork(id);

        // Not before the deadline.
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);

        vm.warp(block.timestamp + 1 days);
        vm.prank(CUST);
        vault.refund(id);
        _assertOneWriteOff(id, 1.5e18);
        assertEq(usdt.balanceOf(CUST), 3e18);
    }

    function test_timeoutRefund_byAdmin_onlyUndelivered() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);
        vm.warp(block.timestamp + 1 days);
        // Delivered: neither the customer nor the admin can take the escrow back by timeout.
        vm.prank(SAFE);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);

        bytes32 id2 = _funded(OP2, CUST, 3e18);
        vm.warp(block.timestamp + 1 days);
        vm.prank(SAFE);
        vault.refund(id2);
        assertEq(uint8(vault.jobStatus(id2)), uint8(JobVault.JobStatus.Refunded));
    }

    function test_disputeRefund_writesOffOnce() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);

        // The admin cannot rule on a delivery nobody disputed.
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotDisputed.selector);
        vault.resolveDispute(id, true);

        vm.prank(CUST);
        vault.dispute(id);
        vm.prank(SAFE);
        vault.resolveDispute(id, true);
        _assertOneWriteOff(id, 1.5e18);
        assertEq(usdt.balanceOf(CUST), 3e18);
    }

    function test_refundWithoutAdvance_isNoWriteOff() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP);
        vault.refund(id);
        assertEq(pool.writtenOffJobs(alice), 0);
        assertEq(pool.customerSideWriteOffJobs(carol), 0);
        assertEq(pool.totalWrittenOff(), 0);
        assertEq(usdt.balanceOf(CUST), 3e18);
    }

    function test_writeOff_drawsReserveBeforePoolCapital() public {
        _cycle(OP2, CUST, 3e18); // reserve 0.006, assets +0.024
        assertEq(pool.reserve(), 0.006e18);
        _loss(OP, CUST, 3e18);   // 1.50 lost: 0.006 from the reserve, 1.494 from pool capital
        assertEq(pool.reserve(), 0);
        assertEq(pool.totalAssets(), SEED + 0.024e18 - 1.494e18);
        // cash on hand still matches the books
        assertEq(usdt.balanceOf(address(pool)), pool.totalAssets() - pool.totalOutstanding() + pool.reserve());
    }

    /// Losses never refill headroom: a starter ID that loses its whole 1.80 cannot borrow again.
    function test_headroomNeverRefills_afterLosingStarterLimit() public {
        assertEq(_loss(OP, CUST, 4e18), 1.8e18);
        assertEq(pool.idHeadroom(alice), 0);
        assertEq(pool.creditOf(OP).lostPrincipal, 1.8e18);

        bytes32 id = _funded(OP, CUST2, 4e18);
        vm.prank(OP);
        vm.expectRevert(FloatPool.AdvanceTooSmall.selector);
        pool.requestAdvance(id);

        // Time does not help, and neither does finishing unfunded work.
        vm.warp(block.timestamp + 6 hours);
        _deliver(id);
        _accept(id);
        assertEq(pool.idHeadroom(alice), 0);
        bytes32 id2 = _funded(OP, CUST3, 4e18);
        vm.prank(OP);
        vm.expectRevert(FloatPool.AdvanceTooSmall.selector);
        pool.requestAdvance(id2);
    }

    function test_partialLoss_leavesOnlyTheRemainder() public {
        _loss(OP, CUST, 3e18); // 1.50 lost, 0.30 left, rate 35%
        bytes32 id = _funded(OP, CUST2, 4e18);
        assertEq(_draw(id), 0.3e18);
    }

    /// The 100 USDT lifetime ceiling counts open advances plus everything ever written off.
    /// Once it is reached, lending stops, however much capital the pool still has.
    function test_lifetimeExposureCap_blocksNewAdvances() public {
        _seed(200e18); // keep the pool liquid so only the exposure ceiling can bind

        // 55 different Agent IDs each lose their 1.80 starter limit: 99.00 written off.
        for (uint256 i = 1; i <= 55; i++) {
            address op = address(uint160(0x100000 + i));
            registry.setHandle(op, string.concat("loser", vm.toString(i)));
            assertEq(_loss(op, CUST, 4e18), 1.8e18);
        }
        assertEq(pool.totalWrittenOff(), 99e18);
        assertEq(pool.totalOutstanding(), 0);
        assertEq(pool.customerSideWriteOffJobs(carol), 55);
        assertEq(pool.customerSideWriteOffPrincipal(carol), 99e18);

        // A fresh ID asking for 1.80 would take lifetime exposure to 100.80.
        bytes32 id = _funded(OP, CUST, 4e18);
        vm.prank(OP);
        vm.expectRevert(FloatPool.ExposureCapExceeded.selector);
        pool.requestAdvance(id);

        // Exactly 1.00 still fits and lands on the ceiling.
        bytes32 id2 = _create(OP2, CUST, 4e18, 1e18);
        _fund(id2);
        assertEq(_draw(id2), 1e18);
        assertEq(pool.totalOutstanding() + pool.totalWrittenOff(), 100e18);

        // Repaying frees that 1.00 again, but the 99.00 lost is gone for good.
        _deliver(id2);
        _accept(id2);
        bytes32 id3 = _create(CUST3, CUST, 4e18, 1e18 + 1);
        _fund(id3);
        vm.prank(CUST3);
        vm.expectRevert(FloatPool.ExposureCapExceeded.selector);
        pool.requestAdvance(id3);

        // And the admin cannot raise the ceiling past the bytecode limit.
        vm.prank(SAFE);
        vm.expectRevert(FloatPool.AboveHardCap.selector);
        pool.setCaps(100e18 + 1, MAX_ADVANCE);
    }

    function test_nonEligibleCustomer_cannotBackAnAdvance() public {
        bytes32 id = _funded(OP, CUST_X, 3e18);
        vm.prank(OP);
        vm.expectRevert(FloatPool.CustomerNotAdvanceEligible.selector);
        pool.requestAdvance(id);
        vm.expectRevert(FloatPool.CustomerNotAdvanceEligible.selector);
        pool.quoteAdvance(id);

        // The job itself still runs and settles without an advance.
        _deliver(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP), 3e18);
    }

    function test_revokingACustomer_blocksOnlyFutureDraws() public {
        bytes32 open = _funded(OP, CUST, 3e18);
        _draw(open);

        vm.prank(SAFE);
        pool.revokeAdvanceEligibleCustomer(carol);
        assertFalse(pool.advanceEligibleCustomer(carol));

        // New draws against this customer stop.
        bytes32 next = _funded(OP2, CUST, 3e18);
        vm.prank(OP2);
        vm.expectRevert(FloatPool.CustomerNotAdvanceEligible.selector);
        pool.requestAdvance(next);

        // The open advance still settles normally, and still earns its credit.
        _deliver(open);
        _accept(open);
        assertEq(pool.acceptedJobs(alice), 1);
        assertEq(pool.totalOutstanding(), 0);

        // The other job can exit either way.
        vm.prank(OP2);
        vault.refund(next);
        assertEq(usdt.balanceOf(CUST), 3e18);
    }
}
