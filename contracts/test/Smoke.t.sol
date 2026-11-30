// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";
import {CreditGatedList} from "../examples/CreditGatedList.sol";

/// Core paths of the customer-released advance, one contract: ask, decline with a
/// suggestion, re-ask, release, settle with credit, and the walk-away refund. Every path ends
/// by checking that the vault holds exactly what its books say is in escrow.
contract SmokeTest is Base {
    uint256 alice;
    uint256 bob;
    uint256 carol;

    function setUp() public override {
        super.setUp();
        alice = _id("alice");
        bob = _id("bob");
        carol = _id("carol");
    }

    // ── Helpers ──

    function _books() internal view {
        assertEq(usdt.balanceOf(address(vault)), vault.totalEscrowed(), "vault balance == totalEscrowed");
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

    function _advance(bytes32 id) internal view returns (uint256 openAsk, uint256 released, uint8 asks) {
        (uint128 o, uint128 r, uint8 n) = vault.advances(id);
        return (o, r, n);
    }

    /// Index of the vault's log with this topic, or type(uint256).max.
    function _find(Vm.Log[] memory logs, bytes32 topic) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == topic) return i;
        }
        return type(uint256).max;
    }

    // ── The whole negotiation, then settlement with credit ──

    function test_askDeclineReask_releaseThenAccept_creditsOperator() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.cap, 1.5e18);
        assertEq(q.byRate, 1.5e18);
        assertEq(q.headroom, 1.8e18);
        assertEq(q.budget, 3e18);
        assertEq(q.rateBps, 5000);
        assertEq(q.askBlocker, 0);
        assertEq(q.releaseBlocker, 8); // no ask open yet

        // Ask #1 for the whole cap, with a note.
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceRequested(id, alice, 1, 1.5e18, 1.5e18, 5000, keccak256("ask-1"));
        vm.prank(OP);
        assertEq(vault.requestAdvance(id, 1.5e18, keccak256("ask-1")), 1);
        q = vault.releasable(id);
        assertEq(q.releaseBlocker, 0);
        assertEq(q.minRelease, 0.375e18);
        assertEq(q.maxRelease, 1.5e18);

        // The customer declines and suggests 1.00. No money moves.
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceDeclined(id, carol, 1, 1.5e18, 1e18, keccak256("decline-1"));
        vm.prank(CUST);
        vault.declineAdvance(id, 1, 1e18, keccak256("decline-1"));
        (uint256 openAsk, uint256 released, uint8 asks) = _advance(id);
        assertEq(openAsk, 0);
        assertEq(released, 0);
        assertEq(asks, 1);
        assertEq(usdt.balanceOf(OP), 0);
        _books();

        // The operator re-asks at the suggestion; the customer releases it.
        assertEq(_ask(id, 1e18), 2);
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceReleased(id, alice, carol, 2, 1e18, 1.5e18, 5000, bytes32(0));
        _release(id, 2, 1e18);

        assertEq(usdt.balanceOf(OP), 1e18);
        assertEq(vault.totalEscrowed(), 2e18);
        assertEq(vault.idOutstanding(alice), 1e18);
        assertEq(vault.totalOutstanding(), 1e18);
        assertEq(vault.idHeadroom(alice), 0.8e18);
        (openAsk, released, asks) = _advance(id);
        assertEq(openAsk, 0);
        assertEq(released, 1e18);
        assertEq(asks, 2);
        _books();

        _deliver(id);
        vm.recordLogs();
        _accept(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertLt(i, logs.length);
        assertEq(logs[i - 1].topics[0], JobVault.AdvanceSettled.selector);
        assertEq(abi.decode(logs[i - 1].data, (uint256)), 1e18);
        assertEq(logs[i].topics[2], bytes32(alice));
        assertEq(logs[i].topics[3], bytes32(carol));
        assertTrue(abi.decode(logs[i].data, (bool)));
        // RateChanged is the very next log: the API reads it at log_index + 1.
        assertEq(logs[i + 1].topics[0], JobVault.RateChanged.selector);
        assertEq(logs[i + 1].topics[1], bytes32(alice));
        assertEq(abi.decode(logs[i + 1].data, (uint16)), 5500);
        assertEq(logs[i + 2].topics[0], JobVault.JobSettled.selector);
        (uint256 releasedEarly, uint256 operatorNet) = abi.decode(logs[i + 2].data, (uint256, uint256));
        assertEq(releasedEarly, 1e18);
        assertEq(operatorNet, 2e18);
        assertEq(logs[i + 3].topics[0], JobVault.SettlementRecorded.selector);
        assertTrue(abi.decode(logs[i + 3].data, (bool)));

        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.idOutstanding(alice), 0);
        assertEq(vault.advanceRate(alice), 5500);
        assertEq(vault.idLimit(alice), 2.3e18);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.settledJobs(alice), 1);
        assertEq(vault.pairCredited(alice, carol), 1);
        assertEq(vault.creditsGranted(carol), 1);
        assertEq(vault.creditOf(OP).rateBps, 5500);
        _books();
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    // ── Release amounts ──

    function test_partialRelease_atTheMinimum_belowReverts() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1.5e18);

        // max(0.10, ceil(25% of 1.50)) = 0.375
        vm.prank(CUST);
        vm.expectRevert(abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.375e18));
        vault.releaseAdvance(id, n, 0.375e18 - 1, bytes32(0));
        _release(id, n, 0.375e18);

        assertEq(usdt.balanceOf(OP), 0.375e18);
        assertEq(vault.totalEscrowed(), 2.625e18);
        (uint256 openAsk, uint256 released,) = _advance(id);
        assertEq(openAsk, 0);
        assertEq(released, 0.375e18);
        _books();

        // On a small ask the 0.10 floor binds: max(0.10, 0.05) = 0.10.
        bytes32 id2 = _funded(OP, CUST2, 3e18);
        n = _ask(id2, 0.2e18);
        vm.prank(CUST2);
        vm.expectRevert(abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.1e18));
        vault.releaseAdvance(id2, n, 0.1e18 - 1, bytes32(0));
        vm.prank(CUST2);
        vault.releaseAdvance(id2, n, 0.1e18, bytes32(0));
        assertEq(usdt.balanceOf(OP), 0.475e18);
        _books();
    }

    function test_aboveAsk_reverts_andMinimumRoundsUp() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1e18 + 1);

        vm.prank(CUST);
        vm.expectRevert(JobVault.AboveAsk.selector);
        vault.releaseAdvance(id, n, 1e18 + 2, bytes32(0));

        // 25% of (1e18 + 1) is 0.25e18 + 0.25, rounded up.
        vm.prank(CUST);
        vm.expectRevert(abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.25e18 + 1));
        vault.releaseAdvance(id, n, 0.25e18, bytes32(0));

        _release(id, n, 1e18 + 1);
        assertEq(usdt.balanceOf(OP), 1e18 + 1);
        _books();
    }

    function test_staleAsk_afterAReplacement() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_ask(id, 1.5e18), 1);
        assertEq(_ask(id, 1.2e18), 2);
        (uint256 openAsk,, uint8 asks) = _advance(id);
        assertEq(openAsk, 1.2e18);
        assertEq(asks, 2);

        vm.prank(CUST);
        vm.expectRevert(JobVault.StaleAsk.selector);
        vault.releaseAdvance(id, 1, 1.2e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.StaleAsk.selector);
        vault.declineAdvance(id, 1, 0, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.StaleAsk.selector);
        vault.releaseAdvance(id, 3, 1.2e18, bytes32(0));

        _release(id, 2, 1.2e18);
        assertEq(usdt.balanceOf(OP), 1.2e18);
        _books();
    }

    function test_overAdvanceCap_onAsk_andRecheckedOnRelease() public {
        bytes32 a = _funded(OP, CUST, 3e18);
        bytes32 b = _funded(OP, CUST2, 3e18);

        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 1.5e18));
        vault.requestAdvance(a, 1.5e18 + 1, bytes32(0));

        // Both asks fit alice's 1.80 limit on their own, but not together.
        uint8 na = _ask(a, 1.5e18);
        uint8 nb = _ask(b, 1.5e18);
        _release(a, na, 1.5e18);

        vm.prank(CUST2);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.3e18));
        vault.releaseAdvance(b, nb, 1.5e18, bytes32(0));
        assertEq(vault.releasable(b).cap, 0.3e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
        _books();
    }

    function test_oneReleasePerJob_thenFinalizeGivesNoCredit() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 1.5e18);

        vm.prank(OP);
        vm.expectRevert(JobVault.DuplicateAdvance.selector);
        vault.requestAdvance(id, 0.1e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.releaseAdvance(id, 1, 0.1e18, bytes32(0));

        _deliver(id);
        vm.warp(block.timestamp + vault.REVIEW_PERIOD());
        vm.recordLogs();
        vm.prank(OP);
        vault.finalizeDelivery(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertFalse(abi.decode(logs[i].data, (bool)));
        assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);

        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.creditsGranted(carol), 0);
        assertEq(vault.advanceRate(alice), 5000);
        assertEq(vault.idHeadroom(alice), 1.8e18);
        _books();
    }

    function test_customerGrantsAtMostThreeCredits() public {
        // carol is the customer each time; four different operators.
        _cycle(OP, CUST, 3e18);
        _cycle(OP2, CUST, 3e18);
        _cycle(CUST2, CUST, 3e18);
        assertEq(vault.creditsGranted(carol), 3);

        _cycle(CUST3, CUST, 3e18);
        uint256 erin = _id("erin");
        assertEq(vault.creditsGranted(carol), 3);
        assertEq(vault.repaidJobs(erin), 1);
        assertEq(vault.acceptedJobs(erin), 0);
        assertEq(vault.advanceRate(erin), 5000);
        assertEq(vault.acceptedJobs(bob), 1);
        _books();
    }

    // ── Walk-away refunds ──

    function test_walkAway_customerGetsTheRemainder_penaltyAtOneOrMore() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _release(id, _ask(id, 1e18), 1e18);

        vm.recordLogs();
        vm.prank(OP);
        vault.refund(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 i = _find(logs, JobVault.AdvanceWrittenOff.selector);
        assertLt(i, logs.length);
        assertEq(logs[i - 1].topics[0], JobVault.JobRefunded.selector);
        assertEq(abi.decode(logs[i - 1].data, (uint256)), 2e18);
        (uint256 amount, bool penalty) = abi.decode(logs[i].data, (uint256, bool));
        assertEq(amount, 1e18);
        assertTrue(penalty);
        assertEq(logs[i + 1].topics[0], JobVault.CustomerSideWriteOffRecorded.selector);
        assertEq(logs[i + 2].topics[0], JobVault.RateChanged.selector);
        assertEq(abi.decode(logs[i + 2].data, (uint16)), 3500);

        assertEq(usdt.balanceOf(CUST), 2e18);
        assertEq(usdt.balanceOf(OP), 1e18);
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.writtenOffPrincipal(alice), 1e18);
        assertEq(vault.advanceRate(alice), 3500);
        assertEq(vault.idHeadroom(alice), 0.8e18);
        assertEq(vault.customerSideWriteOffJobs(carol), 1);
        assertEq(vault.customerSideWriteOffPrincipal(carol), 1e18);
        assertEq(vault.totalWrittenOff(), 1e18);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.idOutstanding(alice), 0);
        _books();

        // The next customer's cap is bound by what is left of the limit.
        bytes32 id2 = _funded(OP, CUST2, 3e18);
        assertEq(vault.releasable(id2).cap, 0.8e18); // min(1.05, 0.80, 3.00)
    }

    function test_walkAway_belowOne_noPenalty_butHeadroomLost() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _release(id, _ask(id, 1.5e18), 0.6e18);

        // The customer refunds after the deadline (the timeout path).
        vm.warp(vault.jobDeadline(id));
        vm.recordLogs();
        vm.prank(CUST);
        vault.refund(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 i = _find(logs, JobVault.AdvanceWrittenOff.selector);
        (, bool penalty) = abi.decode(logs[i].data, (uint256, bool));
        assertFalse(penalty);
        assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);

        assertEq(usdt.balanceOf(CUST), 2.4e18);
        assertEq(usdt.balanceOf(OP), 0.6e18);
        assertEq(vault.advanceRate(alice), 5000);
        assertEq(vault.writtenOffJobs(alice), 1); // every write-off counts
        assertEq(vault.penaltyJobs(alice), 0);    // but only 1 USDT or more is a penalty
        assertEq(vault.creditOf(OP).writeOffs, 1);
        assertEq(vault.writtenOffPrincipal(alice), 0.6e18);
        assertEq(vault.idHeadroom(alice), 1.2e18);
        assertEq(vault.customerSideWriteOffJobs(carol), 1);
        assertEq(vault.customerSideWriteOffPrincipal(carol), 0.6e18);
        _books();
    }

    function test_postedJob_disputeRefund_writesOffAndFreesTheClaim() public {
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        bytes32 id = vault.postJob(bytes32(uint256(77)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.stopPrank();
        _books();
        vm.prank(OP);
        vault.claimJob(id, TERMS);
        assertEq(vault.activeClaims(alice), 1);

        assertEq(_draw(id), 1.5e18);
        _deliver(id);
        vm.prank(CUST);
        vault.dispute(id);
        vm.prank(SAFE);
        vault.resolveDispute(id, true);

        assertEq(usdt.balanceOf(CUST), 1.5e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(vault.activeClaims(alice), 0);
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.advanceRate(alice), 3500);
        _books();
    }

    // ── Pause, registry outage and the deadline ──

    function test_decline_worksPausedAndRegistryDown_askAndReleaseDoNot() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1.5e18);

        vm.prank(SAFE);
        vault.setPaused(true);
        registry.setBroken(true);

        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.releaseAdvance(id, n, 1.5e18, bytes32(0));
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.requestAdvance(id, 1e18, bytes32(0));
        vm.prank(CUST);
        vault.declineAdvance(id, n, 1e18, keccak256("not now"));
        (uint256 openAsk,,) = _advance(id);
        assertEq(openAsk, 0);

        // Unpaused with the registry still down: asking reads it, so it is refused.
        vm.prank(SAFE);
        vault.setPaused(false);
        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.requestAdvance(id, 1e18, bytes32(0));

        // The registry comes back for an ask, then fails before the release.
        registry.setBroken(false);
        n = _ask(id, 1e18);
        registry.setBroken(true);
        vm.prank(CUST);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.releaseAdvance(id, n, 1e18, bytes32(0));
        vm.prank(CUST);
        vault.declineAdvance(id, n, 0, bytes32(0));

        // The exit needs no registry either.
        vm.prank(OP);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(usdt.balanceOf(OP), 0);
        _books();
    }

    function test_declineRules_andDeclineAfterTheDeadline() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1e18);

        vm.prank(CUST);
        vm.expectRevert(JobVault.SuggestionNotLower.selector);
        vault.declineAdvance(id, n, 1e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.AdvanceTooSmall.selector);
        vault.declineAdvance(id, n, 0.1e18 - 1, bytes32(0));
        vm.prank(OP);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.declineAdvance(id, n, 0, bytes32(0));

        vm.warp(vault.jobDeadline(id));
        vm.prank(CUST);
        vm.expectRevert(JobVault.JobDeadlinePassed.selector);
        vault.releaseAdvance(id, n, 1e18, bytes32(0));
        vm.prank(CUST);
        vault.declineAdvance(id, n, 0.1e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.declineAdvance(id, n, 0, bytes32(0));
        _books();
    }

    function test_delivery_closesAtTheDeadline_soTheTimeoutRefundIsNotRaced() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP);
        vault.startWork(id);
        uint64 deadline = vault.jobDeadline(id);

        // A release one second before the deadline is the customer's own choice.
        vm.warp(deadline - 1);
        _release(id, _ask(id, 1e18), 1e18);

        // At the deadline the operator can no longer deliver (checked before the hash).
        vm.warp(deadline);
        vm.prank(OP);
        vm.expectRevert(JobVault.JobDeadlinePassed.selector);
        vault.submitDelivery(id, bytes32(0));
        vm.prank(OP);
        vm.expectRevert(JobVault.JobDeadlinePassed.selector);
        vault.submitDelivery(id, keccak256("late"));

        // So the customer's timeout refund goes through, and R is written off.
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 2e18);
        assertEq(usdt.balanceOf(OP), 1e18);
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.writtenOffPrincipal(alice), 1e18);

        // Delivery one second before the deadline still works.
        bytes32 id2 = _funded(OP2, CUST2, 3e18);
        vm.prank(OP2);
        vault.startWork(id2);
        vm.warp(vault.jobDeadline(id2) - 1);
        vm.prank(OP2);
        vault.submitDelivery(id2, keccak256("on time"));
        assertEq(uint8(vault.jobStatus(id2)), uint8(JobVault.JobStatus.Delivered));
        _books();
    }

    // ── Exact allowance ──

    function test_fundAndPost_needTheExactAllowance() public {
        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        bytes32 postSalt = bytes32(uint256(99));
        uint64 deadline = uint64(block.timestamp + 1 days);
        usdt.mint(CUST, 6e18);

        uint256[3] memory wrong = [uint256(3e18 - 1), 3e18 + 1, type(uint256).max];
        for (uint256 i; i < wrong.length; ++i) {
            vm.startPrank(CUST);
            usdt.approve(address(vault), wrong[i]);
            vm.expectRevert(abi.encodeWithSelector(JobVault.AllowanceNotExact.selector, wrong[i], 3e18));
            vault.fund(id);
            vm.expectRevert(abi.encodeWithSelector(JobVault.AllowanceNotExact.selector, wrong[i], 3e18));
            vault.postJob(postSalt, 3e18, 3e18, TERMS, deadline);
            vm.stopPrank();
        }
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(usdt.transferFromCalls(), 0);

        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        vault.fund(id);
        assertEq(usdt.allowance(CUST, address(vault)), 0);
        usdt.approve(address(vault), 3e18);
        bytes32 p = vault.postJob(postSalt, 3e18, 3e18, TERMS, deadline);
        vm.stopPrank();

        assertEq(usdt.allowance(CUST, address(vault)), 0);
        assertEq(usdt.balanceOf(address(vault)), 6e18);
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.Funded));
        assertEq(uint8(vault.jobStatus(p)), uint8(JobVault.JobStatus.Posted));
        _books();
    }

    function test_release_spendsNoAllowance() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(usdt.transferFromCalls(), 1); // the funding pull

        _release(id, _ask(id, 1.5e18), 1.5e18);
        _deliver(id);
        _accept(id);

        assertEq(usdt.transferFromCalls(), 1);
        assertEq(usdt.allowance(CUST, address(vault)), 0);
        assertEq(usdt.allowance(address(vault), OP), 0);
        assertEq(usdt.balanceOf(OP), 3e18);
        _books();
    }

    // ── Write-offs, penalties and the rate ──

    function test_writeOffs_countEverySize_onlyOneOrMoreIsAPenalty() public {
        CreditGatedList list = new CreditGatedList(IFloatlineCredit(address(vault)), 0);
        assertEq(list.eligible(OP), alice);

        // One base unit under 1 USDT: a write-off, not a penalty.
        bytes32 id = _funded(OP, CUST, 3e18);
        _release(id, _ask(id, 1e18), 1e18 - 1);
        vm.recordLogs();
        vm.prank(OP);
        vault.refund(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        (, bool penalty) = abi.decode(logs[_find(logs, JobVault.AdvanceWrittenOff.selector)].data, (uint256, bool));
        assertFalse(penalty);
        assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);

        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 0);
        assertEq(vault.writtenOffPrincipal(alice), 1e18 - 1);
        assertEq(vault.advanceRate(alice), 5000);
        JobVault.Credit memory c = vault.creditOf(OP);
        assertEq(c.writeOffs, 1);
        assertEq(c.lostPrincipal, 1e18 - 1);
        // A consumer whose policy is "never had a write-off" excludes it.
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, 1e18 - 1));
        list.eligible(OP);

        // Exactly 1 USDT: a write-off and a penalty.
        bytes32 id2 = _funded(OP2, CUST2, 3e18);
        _release(id2, _ask(id2, 1e18), 1e18);
        vm.recordLogs();
        vm.prank(OP2);
        vault.refund(id2);
        logs = vm.getRecordedLogs();
        (, penalty) = abi.decode(logs[_find(logs, JobVault.AdvanceWrittenOff.selector)].data, (uint256, bool));
        assertTrue(penalty);
        assertEq(vault.writtenOffJobs(bob), 1);
        assertEq(vault.penaltyJobs(bob), 1);
        assertEq(vault.advanceRate(bob), 3500);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, 1e18));
        list.eligible(OP2);
        _books();
    }

    function test_rate_aPenaltyBitesAfterGrowthIsCapped() public {
        // Ten credits: 5000 + 5000 is capped at 8500 before any penalty comes off.
        vault.setHistory(alice, 10, 0, 0);
        assertEq(vault.advanceRate(alice), 8500);
        assertEq(vault.idLimit(alice), 6.8e18);

        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 2.55e18);
        vm.prank(OP);
        vault.refund(id);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.advanceRate(alice), 7000); // min(8500, 10000) - 1500, not 10000 - 1500 capped

        // Seeded: a write-off under 1 USDT does not move the rate; penalties floor at 30%.
        vault.setHistory(bob, 10, 2, 1, 0);
        assertEq(vault.advanceRate(bob), 7000);
        vault.setHistory(bob, 0, 1, 0, 0);
        assertEq(vault.advanceRate(bob), 5000);
        vault.setHistory(bob, 0, 2, 2, 0);
        assertEq(vault.advanceRate(bob), 3000);
        vault.setHistory(bob, 3, 2, 2, 0);
        assertEq(vault.advanceRate(bob), 3500); // 6500 - 3000
    }

    // ── releasable ──

    function test_releasable_neverReverts_andNamesBothBlockers() public {
        JobVault.AdvanceQuote memory q = vault.releasable(keccak256("no such job"));
        assertEq(q.askBlocker, 1);
        assertEq(q.releaseBlocker, 1);
        assertEq(q.cap, 0);
        assertEq(q.rateBps, 0);

        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        q = vault.releasable(id); // Created, not funded
        assertEq(q.askBlocker, 2);
        assertEq(q.releaseBlocker, 2);
        _fund(id);

        // Never reads the registry. No ask is open yet.
        registry.setBroken(true);
        q = vault.releasable(id);
        assertEq(q.askBlocker, 0);
        assertEq(q.releaseBlocker, 8);
        assertEq(q.cap, 1.5e18);
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);
        registry.setBroken(false);

        vm.prank(SAFE);
        vault.setPaused(true);
        q = vault.releasable(id);
        assertEq(q.askBlocker, 6);
        assertEq(q.releaseBlocker, 6);
        vm.prank(SAFE);
        vault.setPaused(false);

        _ask(id, 1e18);
        q = vault.releasable(id);
        assertEq(q.askBlocker, 0);
        assertEq(q.releaseBlocker, 0);
        assertEq(q.minRelease, 0.25e18);
        assertEq(q.maxRelease, 1e18);

        // Ask #3 open: no more asks, but the customer can still release it.
        _ask(id, 1.1e18);
        _ask(id, 1.2e18);
        q = vault.releasable(id);
        assertEq(q.askBlocker, 5);
        assertEq(q.releaseBlocker, 0);
        assertEq(q.asks, 3);
        assertEq(q.openAsk, 1.2e18);
        assertEq(q.minRelease, 0.3e18);
        assertEq(q.maxRelease, 1.2e18);

        // Paused: the ask side still names the earlier code.
        vm.prank(SAFE);
        vault.setPaused(true);
        q = vault.releasable(id);
        assertEq(q.askBlocker, 5);
        assertEq(q.releaseBlocker, 6);
        assertEq(q.maxRelease, 0);
        vm.prank(SAFE);
        vault.setPaused(false);

        // Declined: no open ask and no asks left.
        vm.prank(CUST);
        vault.declineAdvance(id, 3, 0, bytes32(0));
        q = vault.releasable(id);
        assertEq(q.askBlocker, 5);
        assertEq(q.releaseBlocker, 8);

        // Already released.
        bytes32 id2 = _funded(OP2, CUST2, 3e18);
        uint256 p = _draw(id2);
        q = vault.releasable(id2);
        assertEq(q.askBlocker, 4);
        assertEq(q.releaseBlocker, 4);
        assertEq(q.released, p);
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);

        // Cap below the 0.10 minimum: an ask is refused with the same cap.
        vault.setHistory(_id("erin"), 0, 0, 1.75e18);
        bytes32 id3 = _funded(CUST3, CUST, 3e18);
        q = vault.releasable(id3);
        assertEq(q.askBlocker, 7);
        assertEq(q.releaseBlocker, 8);
        assertEq(q.cap, 0.05e18);
        assertEq(q.headroom, 0.05e18);
        vm.prank(CUST3);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.05e18));
        vault.requestAdvance(id3, 0.1e18, bytes32(0));

        // Delivered leaves the window.
        _deliver(id2);
        q = vault.releasable(id2);
        assertEq(q.askBlocker, 2);
        assertEq(q.releaseBlocker, 2);

        // Deadline passed (checked before asks used).
        vm.warp(vault.jobDeadline(id));
        q = vault.releasable(id);
        assertEq(q.askBlocker, 3);
        assertEq(q.releaseBlocker, 3);
        _books();
    }

    function test_releasable_releaseRange_followsTheCap() public {
        bytes32 a = _funded(OP, CUST, 3e18);
        bytes32 b = _funded(OP, CUST2, 3e18);
        uint8 nb = _ask(b, 1.5e18);

        // A release on another job leaves 0.40 of alice's 1.80: the cap binds the range.
        _release(a, _ask(a, 1.5e18), 1.4e18);
        JobVault.AdvanceQuote memory q = vault.releasable(b);
        assertEq(q.cap, 0.4e18);
        assertEq(q.releaseBlocker, 0);
        assertEq(q.minRelease, 0.375e18);
        assertEq(q.maxRelease, 0.4e18);

        // Another release leaves 0.30, below this ask's 0.375 minimum.
        bytes32 c = _funded(OP, CUST3, 3e18);
        _release(c, _ask(c, 0.1e18), 0.1e18);
        q = vault.releasable(b);
        assertEq(q.cap, 0.3e18);
        assertEq(q.askBlocker, 0);
        assertEq(q.releaseBlocker, 9);
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);
        vm.prank(CUST2);
        vm.expectRevert(abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.375e18));
        vault.releaseAdvance(b, nb, 0.3e18, bytes32(0));
        vm.prank(CUST2);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.3e18));
        vault.releaseAdvance(b, nb, 0.375e18, bytes32(0));

        // The operator re-asks lower, and the release fits again.
        nb = _ask(b, 0.3e18);
        q = vault.releasable(b);
        assertEq(q.releaseBlocker, 0);
        assertEq(q.minRelease, 0.1e18);
        assertEq(q.maxRelease, 0.3e18);
        _release(b, nb, 0.3e18);
        assertEq(vault.idHeadroom(alice), 0);
        assertEq(usdt.balanceOf(OP), 1.8e18);
        _books();
    }
}
