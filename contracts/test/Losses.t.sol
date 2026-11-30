// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";

/// Refunds after an early release. The customer gets back only what is still in escrow (the
/// price minus the release); the release is written off against the operator's Agent ID and
/// recorded on the customer's, and nobody reimburses the customer.
contract LossesTest is Base {
    uint256 alice;
    uint256 bob;
    uint256 carol;
    uint256 dave;
    uint256 erin;

    function setUp() public override {
        super.setUp();
        alice = _id("alice");
        bob = _id("bob");
        carol = _id("carol");
        dave = _id("dave");
        erin = _id("erin");
    }

    /// One write-off of `principal` on job `id`, alice operating for carol, and nothing else
    /// written off. A write-off of at least 1 USDT is also a penalty (rate 50% -> 35%).
    function _assertOneWriteOff(bytes32 id, uint256 principal) internal view {
        bool penalty = principal >= 1e18;
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), penalty ? 1 : 0);
        assertEq(vault.writtenOffPrincipal(alice), principal);
        assertEq(vault.customerSideWriteOffJobs(carol), 1);
        assertEq(vault.customerSideWriteOffPrincipal(carol), principal);
        assertEq(vault.totalWrittenOff(), principal);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.idOutstanding(alice), 0);
        assertEq(vault.advanceRate(alice), penalty ? 3500 : 5000);
        assertEq(vault.idHeadroom(alice), 1.8e18 - principal);
        assertEq(vault.creditOf(OP).writeOffs, 1);
        assertEq(vault.creditOf(OP).lostPrincipal, principal);
        (uint128 openAsk, uint128 released,) = vault.advances(id);
        assertEq(openAsk, 0);
        assertEq(released, principal); // the release stays on the job's record
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.Refunded));
        assertEq(vault.terminalAt(id), block.timestamp);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(usdt.balanceOf(SAFE), 0);
    }

    function _ask(bytes32 id, uint256 amount) internal returns (uint8 askNo) {
        (, address op,) = _partiesPay(id);
        vm.prank(op);
        askNo = vault.requestAdvance(id, amount, bytes32(0));
    }

    function _release(bytes32 id, uint8 askNo, uint256 amount) internal {
        (address cust,,) = _partiesPay(id);
        vm.prank(cust);
        vault.releaseAdvance(id, askNo, amount, bytes32(0));
    }

    /// A 3.00 job where the customer releases exactly `r` and the operator then refunds.
    /// Returns the penalty flag of the AdvanceWrittenOff log and whether RateChanged was logged.
    function _walkAway(address op, address cust, uint256 r) internal returns (bool penalty, bool rateChanged) {
        bytes32 id = _funded(op, cust, 3e18);
        _release(id, _ask(id, r), r);
        uint256 custBefore = usdt.balanceOf(cust);

        vm.recordLogs();
        vm.prank(op);
        vault.refund(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(vault)) continue;
            if (logs[i].topics[0] == JobVault.AdvanceWrittenOff.selector) {
                uint256 amount;
                (amount, penalty) = abi.decode(logs[i].data, (uint256, bool));
                assertEq(amount, r);
                found = true;
            }
            if (logs[i].topics[0] == JobVault.RateChanged.selector) rateChanged = true;
        }
        assertTrue(found, "AdvanceWrittenOff logged");
        assertEq(usdt.balanceOf(cust) - custBefore, 3e18 - r); // the customer gets P - R
    }

    function test_operatorRefund_writesOffOnce_againstBothIds() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 1.5e18);

        vm.expectEmit(true, false, false, true, address(vault));
        emit JobVault.JobRefunded(id, 1.5e18);
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobVault.AdvanceWrittenOff(id, alice, carol, 1.5e18, true);
        vm.expectEmit(true, true, false, true, address(vault));
        emit JobVault.CustomerSideWriteOffRecorded(id, carol, 1.5e18);
        vm.expectEmit(true, false, false, true, address(vault));
        emit JobVault.RateChanged(alice, 3500);
        vm.prank(OP);
        vault.refund(id);

        _assertOneWriteOff(id, 1.5e18);
        assertEq(usdt.balanceOf(CUST), 1.5e18); // only what was still in escrow comes back
        assertEq(usdt.balanceOf(OP), 1.5e18);   // the operator keeps the release; nobody reimburses the customer

        // A terminal job cannot be refunded or written off again.
        vm.prank(OP);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);
        vm.warp(vault.jobDeadline(id));
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.totalWrittenOff(), 1.5e18);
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
        vm.warp(vault.jobDeadline(id) - 1);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);

        // At the deadline delivery is closed, so a late delivery cannot race the refund.
        vm.warp(vault.jobDeadline(id));
        vm.prank(OP);
        vm.expectRevert(JobVault.JobDeadlinePassed.selector);
        vault.submitDelivery(id, keccak256("late"));

        vm.prank(CUST);
        vault.refund(id);
        _assertOneWriteOff(id, 1.5e18);
        assertEq(usdt.balanceOf(CUST), 1.5e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
    }

    function test_timeoutRefund_byAdmin_onlyUndelivered() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        // Delivered: neither the customer nor the admin can take the escrow back by timeout.
        vm.prank(SAFE);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(id);

        bytes32 id2 = _funded(OP2, CUST, 3e18);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.prank(SAFE);
        vault.refund(id2);
        assertEq(uint8(vault.jobStatus(id2)), uint8(JobVault.JobStatus.Refunded));
        // The money goes only to the customer, never to the Safe.
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(vault.writtenOffJobs(bob), 0);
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
        assertEq(usdt.balanceOf(CUST), 1.5e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
    }

    /// A dispute has no adjudication deadline. Past the review period and the job's deadline,
    /// the escrow stays put until one of the permitted exits: the customer accepts, the
    /// operator concedes a refund, or the Safe rules either way.
    function test_unresolvedDispute_pastReviewPeriod_eachPermittedExit() public {
        bytes32 a = _funded(OP, CUST, 3e18);      // customer accepts
        bytes32 b = _funded(OP2, CUST, 3e18);     // operator concedes
        bytes32 c = _funded(CUST2, CUST, 3e18);   // Safe rules refund
        bytes32 d = _funded(CUST3, CUST, 3e18);   // Safe rules settle
        bytes32[4] memory ids = [a, b, c, d];
        for (uint256 i; i < 4; ++i) {
            assertEq(_draw(ids[i]), 1.5e18);
            _deliver(ids[i]);
            vm.prank(CUST);
            vault.dispute(ids[i]);
        }
        vm.warp(vm.getBlockTimestamp() + vault.REVIEW_PERIOD() + 1 days);
        assertEq(vault.totalEscrowed(), 6e18);

        // Blocked for every one of them: no finalize, no timeout refund of a delivery, no
        // second dispute.
        for (uint256 i; i < 4; ++i) {
            (, address op,) = _partiesPay(ids[i]);
            vm.prank(op);
            vm.expectRevert(JobVault.AlreadyDisputed.selector);
            vault.finalizeDelivery(ids[i]);
            vm.prank(CUST);
            vm.expectRevert(JobVault.InvalidStatus.selector);
            vault.refund(ids[i]);
            vm.prank(SAFE);
            vm.expectRevert(JobVault.InvalidStatus.selector);
            vault.refund(ids[i]);
            vm.prank(CUST);
            vm.expectRevert(JobVault.AlreadyDisputed.selector);
            vault.dispute(ids[i]);
        }
        assertEq(usdt.balanceOf(address(vault)), 6e18);

        // a: the customer accepts after all. Settled and credited.
        _accept(a);
        assertEq(uint8(vault.jobStatus(a)), uint8(JobVault.JobStatus.Accepted));
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(vault.acceptedJobs(alice), 1);

        // b: the operator concedes. Customer gets P - R; the release is written off.
        vm.prank(OP2);
        vault.refund(b);
        assertEq(uint8(vault.jobStatus(b)), uint8(JobVault.JobStatus.Refunded));
        assertEq(usdt.balanceOf(OP2), 1.5e18);
        assertEq(vault.penaltyJobs(bob), 1);

        // c: the Safe rules for the customer. Same money as b.
        vm.prank(SAFE);
        vault.resolveDispute(c, true);
        assertEq(uint8(vault.jobStatus(c)), uint8(JobVault.JobStatus.Refunded));
        assertEq(usdt.balanceOf(CUST2), 1.5e18);
        assertEq(vault.penaltyJobs(dave), 1);

        // d: the Safe rules for the operator. Paid in full, with no credit.
        vm.prank(SAFE);
        vault.resolveDispute(d, false);
        assertEq(uint8(vault.jobStatus(d)), uint8(JobVault.JobStatus.Accepted));
        assertEq(usdt.balanceOf(CUST3), 3e18);
        assertEq(vault.repaidJobs(erin), 1);
        assertEq(vault.acceptedJobs(erin), 0);

        assertEq(usdt.balanceOf(CUST), 3e18); // 1.50 back from b and 1.50 from c
        assertEq(vault.customerSideWriteOffJobs(carol), 2);
        assertEq(vault.customerSideWriteOffPrincipal(carol), 3e18);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
    }

    function test_refundWithoutAdvance_isNoWriteOff() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        // An ask that was never released moves nothing and is no write-off either.
        _ask(id, 1.5e18);
        vm.prank(OP);
        vault.refund(id);
        assertEq(vault.writtenOffJobs(alice), 0);
        assertEq(vault.penaltyJobs(alice), 0);
        assertEq(vault.writtenOffPrincipal(alice), 0);
        assertEq(vault.customerSideWriteOffJobs(carol), 0);
        assertEq(vault.totalWrittenOff(), 0);
        assertEq(vault.advanceRate(alice), 5000);
        assertEq(vault.idHeadroom(alice), 1.8e18);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(usdt.balanceOf(OP), 0);
    }

    /// Losses never refill headroom: a starter ID that loses its whole 1.80 can never have
    /// anything released to it again.
    function test_headroomNeverRefills_afterLosingStarterLimit() public {
        assertEq(_loss(OP, CUST, 4e18), 1.8e18);
        assertEq(usdt.balanceOf(CUST), 2.2e18); // 4.00 - 1.80
        assertEq(vault.idHeadroom(alice), 0);
        assertEq(vault.creditOf(OP).lostPrincipal, 1.8e18);

        bytes32 id = _funded(OP, CUST2, 4e18);
        assertEq(vault.releasable(id).cap, 0);
        assertEq(vault.releasable(id).askBlocker, 7);
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0));
        vault.requestAdvance(id, 0.1e18, bytes32(0));

        // Time does not help, and neither does finishing work with no release.
        vm.warp(vm.getBlockTimestamp() + 6 hours);
        _deliver(id);
        _accept(id);
        assertEq(vault.idHeadroom(alice), 0);
        bytes32 id2 = _funded(OP, CUST3, 4e18);
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0));
        vault.requestAdvance(id2, 0.1e18, bytes32(0));
    }

    function test_partialLoss_customerGetsTheRemainder() public {
        // A counter paid in cash: alice asks 1.50, carol releases 0.60, then alice walks away.
        bytes32 id = _funded(OP, CUST, 3e18);
        _release(id, _ask(id, 1.5e18), 0.6e18);
        vm.prank(OP);
        vault.refund(id);

        // carol gets back the 2.40 still in escrow and is out the 0.60 she released.
        assertEq(usdt.balanceOf(CUST), 2.4e18);
        assertEq(usdt.balanceOf(OP), 0.6e18);
        _assertOneWriteOff(id, 0.6e18); // under 1 USDT: no penalty, rate stays 50%

        // alice's next cap is bound by what is left: min(1.50, 1.20, 3.00) = 1.20.
        bytes32 next = _funded(OP, CUST2, 3e18);
        assertEq(_draw(next), 1.2e18);

        // A bigger loss leaves less: bob loses 1.50 (rate 35%), so only 0.30 is left for him
        // even on a 4.00 job, min(1.40, 0.30, 4.00).
        assertEq(_loss(OP2, CUST3, 3e18), 1.5e18);
        assertEq(usdt.balanceOf(CUST3), 1.5e18);
        assertEq(vault.advanceRate(bob), 3500);
        bytes32 bobNext = _funded(OP2, CUST_X, 4e18);
        assertEq(_draw(bobNext), 0.3e18);
    }

    /// Every write-off counts in writtenOffJobs and lostPrincipal, whatever its size. Only one of
    /// at least 1 USDT is a penalty: it counts in penaltyJobs and cuts the rate.
    function test_writeOffs_countEverySize_onlyOneUsdtOrMoreIsAPenalty() public {
        (bool penalty, bool rateChanged) = _walkAway(OP, CUST, 0.6e18);
        assertFalse(penalty);
        assertFalse(rateChanged);
        (penalty, rateChanged) = _walkAway(OP2, CUST, 1e18 - 1);
        assertFalse(penalty);
        assertFalse(rateChanged);
        (penalty, rateChanged) = _walkAway(CUST2, CUST, 1e18);
        assertTrue(penalty);
        assertTrue(rateChanged);
        (penalty, rateChanged) = _walkAway(CUST3, CUST, 1e18 + 1);
        assertTrue(penalty);
        assertTrue(rateChanged);

        uint256[4] memory ids = [alice, bob, dave, erin];
        uint256[4] memory lost = [uint256(0.6e18), 1e18 - 1, 1e18, 1e18 + 1];
        for (uint256 i; i < 4; ++i) {
            bool isPenalty = lost[i] >= 1e18;
            assertEq(vault.writtenOffJobs(ids[i]), 1);
            assertEq(vault.penaltyJobs(ids[i]), isPenalty ? 1 : 0);
            assertEq(vault.writtenOffPrincipal(ids[i]), lost[i]);
            assertEq(vault.advanceRate(ids[i]), isPenalty ? 3500 : 5000);
            assertEq(vault.idHeadroom(ids[i]), 1.8e18 - lost[i]);
        }
        assertEq(vault.creditOf(OP).writeOffs, 1);
        assertEq(vault.creditOf(OP).lostPrincipal, 0.6e18);
        assertEq(vault.customerSideWriteOffJobs(carol), 4);
        assertEq(vault.customerSideWriteOffPrincipal(carol), 3.6e18);
        assertEq(vault.totalWrittenOff(), 3.6e18);

        // The next caps on a 3.00 job: after 0.60, min(1.50, 1.20, 3.00) = 1.20; after 1.00,
        // min(1.05, 0.80, 3.00) = 0.80.
        assertEq(vault.releasable(_funded(OP, CUST_X, 3e18)).cap, 1.2e18);
        assertEq(vault.releasable(_funded(CUST2, CUST_X, 3e18)).cap, 0.8e18);
    }
}
