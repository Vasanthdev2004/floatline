// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";

/// The freeze-review amendments (spec section 19, A15-A18):
///   A15 the customer refunds an idle claim (posted, still Funded, nothing released) once
///       CLAIM_START_GRACE has passed since the claim;
///   A16 the operator withdraws its own open ask;
///   A17 the Safe cannot rule a dispute on a job where it is the customer or the operator;
///   A18 the documented check order of createJob and claimJob.
contract FreezeTest is Base {
    event JobRefunded(bytes32 indexed jobId, uint256 customerAmount);
    event AdvanceWithdrawn(bytes32 indexed jobId, uint256 indexed operatorId, uint8 askNo, uint256 amount);

    uint256 constant PRICE = 5e18;
    address constant STRANGER = address(0x5757);
    address constant NEW_SAFE = address(0x5AF2);

    uint256 bob;

    function setUp() public override {
        super.setUp();
        bob = _id("bob");
    }

    // ── Helpers ──

    function _post(uint256 pay, uint64 delay) internal returns (bytes32 id) {
        usdt.mint(CUST, pay);
        vm.startPrank(CUST);
        usdt.approve(address(vault), pay);
        id = vault.postJob(bytes32(++salt), pay, pay, TERMS, uint64(block.timestamp + delay));
        vm.stopPrank();
    }

    /// carol posts a 5.00 job with a 7-day deadline and bob claims it now.
    function _postAndClaim() internal returns (bytes32 id) {
        id = _post(PRICE, 7 days);
        vm.prank(OP2);
        vault.claimJob(id, TERMS);
    }

    function _ask(bytes32 id, address op, uint256 amount) internal returns (uint8 askNo) {
        vm.prank(op);
        askNo = vault.requestAdvance(id, amount, bytes32(0));
    }

    function _books() internal view {
        assertEq(usdt.balanceOf(address(vault)), vault.totalEscrowed(), "vault balance == totalEscrowed");
    }

    function _status(bytes32 id) internal view returns (uint8) {
        return uint8(vault.jobStatus(id));
    }

    // ─────────────────────────────────────────────────────────────────────
    // A15: idle claim refund
    // ─────────────────────────────────────────────────────────────────────

    function test_A15_claimRecordsClaimTime() public {
        vm.warp(1_000_000);
        bytes32 id = _post(PRICE, 7 days);
        assertEq(vault.claimedAt(id), 0, "unclaimed post: 0");
        vm.warp(1_000_123);
        vm.prank(OP2);
        vault.claimJob(id, TERMS);
        assertEq(vault.claimedAt(id), 1_000_123);
        assertEq(vault.CLAIM_START_GRACE(), 1 hours);
        // A created job never gets a claim time.
        bytes32 created = _funded(OP, CUST2, 3e18);
        assertEq(vault.claimedAt(created), 0);
    }

    function test_A15_refundInsideGrace_reverts() public {
        bytes32 id = _postAndClaim();
        uint256 t0 = block.timestamp;
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.warp(t0 + 1 hours - 1);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        assertEq(_status(id), uint8(JobVault.JobStatus.Funded));
        assertEq(usdt.balanceOf(CUST), 0);
    }

    function test_A15_refundAfterGrace_paysThePrice_noWriteOff() public {
        bytes32 id = _postAndClaim();
        assertEq(vault.activeClaims(bob), 1);
        vm.warp(block.timestamp + 1 hours);

        vm.expectEmit(true, true, true, true, address(vault));
        emit JobRefunded(id, PRICE);
        vm.prank(CUST);
        vault.refund(id);

        assertEq(usdt.balanceOf(CUST), PRICE, "the whole price back");
        assertEq(usdt.balanceOf(OP2), 0);
        assertEq(_status(id), uint8(JobVault.JobStatus.Refunded));
        assertEq(vault.terminalAt(id), block.timestamp);
        assertEq(vault.activeClaims(bob), 0, "claim slot freed");
        // Nothing was released, so nothing is written off on either record.
        assertEq(vault.writtenOffJobs(bob), 0);
        assertEq(vault.penaltyJobs(bob), 0);
        assertEq(vault.writtenOffPrincipal(bob), 0);
        assertEq(vault.customerSideWriteOffJobs(_id("carol")), 0);
        assertEq(vault.totalWrittenOff(), 0);
        assertEq(vault.settledJobs(bob), 0);
        assertEq(vault.advanceRate(bob), 5000);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
        _books();
    }

    /// A claim made one second before the deadline gets no grace of its own: at the deadline
    /// the usual timeout refund opens for the customer and for a Safe that is not a party,
    /// whatever the age of the claim. Before the deadline the one-second-old claim holds.
    function test_A15_claimJustBeforeDeadline_timeoutRefundStillOpens() public {
        bytes32 id = _post(PRICE, 2 hours);
        (,,,,,,, uint64 deadline,,,) = vault.jobs(id);
        vm.warp(deadline - 1);
        vm.prank(OP2);
        vault.claimJob(id, TERMS);
        assertEq(vault.claimedAt(id), deadline - 1);

        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);

        vm.warp(deadline);
        uint256 snap = vm.snapshotState();

        vm.prank(SAFE);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), PRICE, "Safe's timeout refund: the whole price to the customer");
        assertEq(usdt.balanceOf(SAFE), 0, "the Safe receives nothing");
        assertEq(_status(id), uint8(JobVault.JobStatus.Refunded));
        assertEq(vault.activeClaims(bob), 0, "claim slot freed");
        assertEq(vault.writtenOffJobs(bob), 0);
        _books();

        vm.revertToState(snap);
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), PRICE, "customer's timeout refund: the whole price");
        assertEq(_status(id), uint8(JobVault.JobStatus.Refunded));
        assertEq(vault.activeClaims(bob), 0);
        assertEq(vault.writtenOffJobs(bob), 0);
        _books();
    }

    function test_A15_fuzz_graceBoundary(uint256 dt) public {
        dt = bound(dt, 0, 7 days - 1);
        bytes32 id = _postAndClaim();
        vm.warp(block.timestamp + dt);
        vm.prank(CUST);
        if (dt < 1 hours) vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        if (dt >= 1 hours) assertEq(usdt.balanceOf(CUST), PRICE);
        _books();
    }

    function test_A15_afterStartWork_revertsUntilDeadline() public {
        bytes32 id = _postAndClaim();
        (,,,,,,, uint64 deadline,,,) = vault.jobs(id);
        vm.prank(OP2);
        vault.startWork(id);
        vm.warp(block.timestamp + 2 hours);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.warp(deadline - 1);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        // The usual timeout refund at the deadline.
        vm.warp(deadline);
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), PRICE);
        assertEq(vault.activeClaims(bob), 0);
        _books();
    }

    function test_A15_withRelease_revertsUntilDeadline_thenWritesOff() public {
        bytes32 id = _postAndClaim();
        (,,,,,,, uint64 deadline,,,) = vault.jobs(id);
        // Ask and release while still Funded (no startWork).
        uint8 askNo = _ask(id, OP2, 0.5e18);
        vm.prank(CUST);
        vault.releaseAdvance(id, askNo, 0.5e18, bytes32(0));
        assertEq(_status(id), uint8(JobVault.JobStatus.Funded));

        vm.warp(block.timestamp + 1 hours);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);

        vm.warp(deadline);
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), PRICE - 0.5e18);
        assertEq(vault.writtenOffJobs(bob), 1, "the timeout refund writes the release off as before");
        assertEq(vault.activeClaims(bob), 0);
        _books();
    }

    function test_A15_openAskWithoutRelease_doesNotBlock() public {
        bytes32 id = _postAndClaim();
        _ask(id, OP2, 1e18);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), PRICE);
        assertEq(vault.writtenOffJobs(bob), 0);
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.releaseBlocker, 2, "job ended: the open ask lapsed");
        _books();
    }

    function test_A15_claimerCanClaimAgain() public {
        bytes32 id = _postAndClaim();
        bytes32 next = _post(3e18, 1 days);
        vm.prank(OP2);
        vm.expectRevert(JobVault.ClaimLimit.selector);
        vault.claimJob(next, TERMS);

        vm.warp(block.timestamp + 1 hours);
        vm.prank(CUST);
        vault.refund(id);

        vm.prank(OP2);
        vault.claimJob(next, TERMS);
        assertEq(_status(next), uint8(JobVault.JobStatus.Funded));
        assertEq(vault.activeClaims(bob), 1);
        assertEq(vault.claimedAt(next), block.timestamp);
        _books();
    }

    function test_A15_onlyTheCustomer() public {
        bytes32 id = _postAndClaim();
        vm.warp(block.timestamp + 1 hours);
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.prank(STRANGER);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.prank(CUST2);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        assertEq(_status(id), uint8(JobVault.JobStatus.Funded));
    }

    function test_A15_createdJob_unchanged() public {
        bytes32 id = _funded(OP, CUST, 3e18); // 1-day deadline
        vm.warp(block.timestamp + 2 hours);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
    }

    function test_A15_isAnExit_pausedAndRegistryDown() public {
        bytes32 id = _postAndClaim();
        vm.warp(block.timestamp + 1 hours);
        vm.prank(SAFE);
        vault.setPaused(true);
        registry.setBroken(true);
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), PRICE);
        assertEq(vault.activeClaims(bob), 0);
        _books();
    }

    function test_A15_escrowInvariant_withOtherLiveJobs() public {
        bytes32 live = _funded(OP, CUST2, 4e18);
        _draw(live);
        bytes32 id = _postAndClaim();
        bytes32 open = _post(2e18, 1 days);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(CUST);
        vault.refund(id);
        _books();
        assertEq(vault.totalEscrowed(), 4e18 - vault.totalOutstanding() + 2e18);
        assertEq(_status(open), uint8(JobVault.JobStatus.Posted));
    }

    // ─────────────────────────────────────────────────────────────────────
    // A16: the operator withdraws its open ask
    // ─────────────────────────────────────────────────────────────────────

    function test_A16_withdraw_thenReleaseReverts() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 askNo = _ask(id, OP, 1e18);

        vm.expectEmit(true, true, true, true, address(vault));
        emit AdvanceWithdrawn(id, _id("alice"), askNo, 1e18);
        vm.prank(OP);
        vault.withdrawAsk(id, askNo);

        (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
        assertEq(openAsk, 0);
        assertEq(released, 0);
        assertEq(asks, 1, "the withdrawn ask still counts");

        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.releaseBlocker, 8, "treated like a decline");
        assertEq(q.askBlocker, 0);

        vm.prank(CUST);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.releaseAdvance(id, askNo, 1e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.declineAdvance(id, askNo, 0, bytes32(0));
        vm.prank(OP);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.withdrawAsk(id, askNo);
        assertEq(usdt.balanceOf(OP), 0);
        _books();
    }

    function test_A16_staleAskNo() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _ask(id, OP, 1e18);
        uint8 second = _ask(id, OP, 0.8e18); // replaces ask 1
        vm.prank(OP);
        vm.expectRevert(JobVault.StaleAsk.selector);
        vault.withdrawAsk(id, 1);
        vm.prank(OP);
        vm.expectRevert(JobVault.StaleAsk.selector);
        vault.withdrawAsk(id, 3);
        vm.prank(OP);
        vault.withdrawAsk(id, second);
    }

    function test_A16_wrongCaller() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 askNo = _ask(id, OP, 1e18);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.withdrawAsk(id, askNo);
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.withdrawAsk(id, askNo);
        vm.prank(OP2);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.withdrawAsk(id, askNo);
        (uint128 openAsk,,) = vault.advances(id);
        assertEq(openAsk, 1e18);
    }

    function test_A16_statusAndUnknownJob() public {
        vm.prank(OP);
        vm.expectRevert(JobVault.UnknownJob.selector);
        vault.withdrawAsk(bytes32(uint256(123)), 1);

        bytes32 created = _create(OP, CUST, 3e18, 3e18);
        vm.prank(OP);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.withdrawAsk(created, 1);

        // An ask open at delivery lapses; it cannot be withdrawn after.
        bytes32 id = _funded(OP, CUST2, 3e18);
        uint8 askNo = _ask(id, OP, 1e18);
        _deliver(id);
        vm.prank(OP);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.withdrawAsk(id, askNo);

        // No ask yet.
        bytes32 fresh = _funded(OP, CUST3, 3e18);
        vm.prank(OP);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.withdrawAsk(fresh, 0);
    }

    function test_A16_worksInProgress() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP);
        vault.startWork(id);
        uint8 askNo = _ask(id, OP, 1e18);
        vm.prank(OP);
        vault.withdrawAsk(id, askNo);
        assertEq(vault.releasable(id).releaseBlocker, 8);
    }

    function test_A16_worksPaused_afterDeadline_registryDown() public {
        bytes32 a = _funded(OP, CUST, 3e18);
        bytes32 b = _funded(OP2, CUST2, 3e18);
        bytes32 c = _funded(OP, CUST3, 3e18);
        uint8 askA = _ask(a, OP, 1e18);
        uint8 askB = _ask(b, OP2, 1e18);
        uint8 askC = _ask(c, OP, 0.2e18);

        // Paused.
        vm.prank(SAFE);
        vault.setPaused(true);
        vm.prank(OP);
        vault.withdrawAsk(a, askA);
        vm.prank(SAFE);
        vault.setPaused(false);

        // Registry down.
        registry.setBroken(true);
        vm.prank(OP2);
        vault.withdrawAsk(b, askB);
        registry.setBroken(false);

        // After the deadline (1 day).
        vm.warp(block.timestamp + 1 days);
        vm.prank(OP);
        vault.withdrawAsk(c, askC);

        (uint128 oa,,) = vault.advances(a);
        (uint128 ob,,) = vault.advances(b);
        (uint128 oc,,) = vault.advances(c);
        assertEq(oa + ob + oc, 0);
    }

    function test_A16_countsTowardMaxAsks() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        for (uint8 k = 1; k <= 3; ++k) {
            uint8 askNo = _ask(id, OP, 1e18);
            assertEq(askNo, k);
            vm.prank(OP);
            vault.withdrawAsk(id, askNo);
        }
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.askBlocker, 5);
        assertEq(q.releaseBlocker, 8);
        vm.prank(OP);
        vm.expectRevert(JobVault.AskLimit.selector);
        vault.requestAdvance(id, 1e18, bytes32(0));
    }

    function test_A16_reaskAfterWithdraw_thenRelease() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 one = _ask(id, OP, 1.5e18);
        vm.prank(OP);
        vault.withdrawAsk(id, one);
        uint8 second = _ask(id, OP, 0.5e18);
        assertEq(second, 2);
        vm.prank(CUST);
        vault.releaseAdvance(id, second, 0.5e18, bytes32(0));
        assertEq(usdt.balanceOf(OP), 0.5e18);
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // A17: the Safe cannot rule its own dispute
    // ─────────────────────────────────────────────────────────────────────

    function test_A17_safeAsCustomer_cannotRule() public {
        registry.setHandle(SAFE, "safe");
        bytes32 id = _create(OP, SAFE, 3e18, 3e18);
        _fund(id);
        _deliver(id);
        vm.prank(SAFE);
        vault.dispute(id);

        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.resolveDispute(id, true);
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.resolveDispute(id, false);

        // The parties' own exits stay open: the customer may still accept.
        vm.prank(SAFE);
        vault.acceptDelivery(id);
        assertEq(usdt.balanceOf(OP), 3e18);
    }

    function test_A17_safeAsOperator_cannotRule_newAdminCan() public {
        registry.setHandle(SAFE, "safe");
        bytes32 id = _create(SAFE, CUST, 3e18, 3e18);
        _fund(id);
        _deliver(id);
        vm.prank(CUST);
        vault.dispute(id);

        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.resolveDispute(id, false);

        // After an admin handoff, the new admin (not a party) can rule.
        vm.prank(SAFE);
        vault.transferAdmin(NEW_SAFE);
        vm.warp(block.timestamp + vault.ADMIN_TRANSFER_DELAY());
        vm.prank(NEW_SAFE);
        vault.acceptAdmin();
        vm.prank(NEW_SAFE);
        vault.resolveDispute(id, true);
        assertEq(usdt.balanceOf(CUST), 3e18);
        _books();
    }

    function test_A17_nonPartySafe_stillRules() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _deliver(id);
        vm.prank(CUST);
        vault.dispute(id);
        vm.prank(SAFE);
        vault.resolveDispute(id, false);
        assertEq(usdt.balanceOf(OP), 3e18);
    }

    // ─────────────────────────────────────────────────────────────────────
    // A18: documented check order
    // ─────────────────────────────────────────────────────────────────────

    function test_A18_createJob_pauseFirst() public {
        vm.prank(SAFE);
        vault.setPaused(true);
        vm.prank(NOBODY);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(0), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
    }

    function test_A18_createJob_nonHolderNamingAnother_getsNotAuthorized_beforeRegistry() public {
        vm.prank(NOBODY);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.createJob(bytes32(0), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        // The registry is not read before this check: with it down the error is the same.
        registry.setBroken(true);
        vm.prank(NOBODY);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.createJob(bytes32(0), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        registry.setBroken(false);
        // Naming itself, the non-holder gets AgentIdRequired(caller), before the arguments.
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.createJob(bytes32(0), address(0), NOBODY, 0, 0, bytes32(0), 0);
    }

    function test_A18_claimJob_pauseFirst_thenAgentId() public {
        vm.prank(SAFE);
        vault.setPaused(true);
        vm.prank(NOBODY);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.claimJob(bytes32(uint256(7)), TERMS);
        vm.prank(SAFE);
        vault.setPaused(false);
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.claimJob(bytes32(uint256(7)), TERMS);
    }
}
