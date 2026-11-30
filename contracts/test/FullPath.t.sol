// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";

/// The happy path end to end, with and without an early release, and how the cap on one job is
/// set: min(floor(price x rate / 10000), the Agent ID's headroom, the job's budget).
contract FullPathTest is Base {
    uint256 alice;
    uint256 carol;

    function setUp() public override {
        super.setUp();
        alice = _id("alice");
        carol = _id("carol");
    }

    function test_create_bindsIdentity_fundPullsExactlyThePrice_quoteRespectsBudget() public {
        bytes32 s = bytes32(uint256(7));
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobVault.JobIdentityBound(vault.deriveJobId(OP, s), alice, carol);
        vm.prank(OP);
        bytes32 id = vault.createJob(s, CUST, OP, 3e18, 1e18, TERMS, uint64(block.timestamp + 1 days));

        // The allowance must equal the price exactly: an oversized or a short one cannot fund.
        usdt.mint(CUST, 10e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 10e18);
        vm.expectRevert(abi.encodeWithSelector(JobVault.AllowanceNotExact.selector, 10e18, 3e18));
        vault.fund(id);
        usdt.approve(address(vault), 3e18 - 1);
        vm.expectRevert(abi.encodeWithSelector(JobVault.AllowanceNotExact.selector, 3e18 - 1, 3e18));
        vault.fund(id);
        assertEq(usdt.transferFromCalls(), 0);

        usdt.approve(address(vault), 3e18);
        vault.fund(id);
        vm.stopPrank();
        assertEq(usdt.balanceOf(address(vault)), 3e18);
        assertEq(usdt.balanceOf(CUST), 7e18);
        assertEq(usdt.allowance(CUST, address(vault)), 0);
        assertEq(usdt.transferFromCalls(), 1);
        assertEq(vault.totalEscrowed(), 3e18);

        // The 1.00 budget binds below 50% of 3.00.
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.cap, 1e18);
        assertEq(q.byRate, 1.5e18);
        assertEq(q.headroom, 1.8e18);
        assertEq(q.budget, 1e18);
        assertEq(q.rateBps, 5000);
        assertEq(q.askBlocker, 0);
        assertEq(q.releaseBlocker, 8); // no ask open yet
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 1e18));
        vault.requestAdvance(id, 1e18 + 1, bytes32(0));
    }

    /// The worked example: a 3 USDT job for a new operator. Rate 50% gives a cap of 1.50, under
    /// the 1.80 starter limit. The customer releases 1.50 early; at acceptance the operator
    /// receives the other 1.50, so it ends with the whole 3.00. Floatline charges no protocol
    /// fee; each user pays BSC network gas.
    function test_fullPath_workedExample_releasedEarlyThenRestAtSettlement() public {
        bytes32 id = _funded(OP, CUST, 3e18);

        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.cap, 1.5e18);
        assertEq(q.rateBps, 5000);

        // ask, then release. The event carries the cap measured before the money moved (1.50),
        // not the 0.30 of headroom left after it.
        vm.prank(OP);
        uint8 n = vault.requestAdvance(id, 1.5e18, bytes32(0));
        assertEq(n, 1);
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobVault.AdvanceReleased(id, alice, carol, 1, 1.5e18, 1.5e18, 5000, bytes32(0));
        vm.prank(CUST);
        vault.releaseAdvance(id, n, 1.5e18, bytes32(0));

        assertEq(usdt.balanceOf(OP), 1.5e18);
        assertEq(usdt.balanceOf(address(vault)), 1.5e18);
        assertEq(vault.totalEscrowed(), 1.5e18);
        assertEq(vault.totalOutstanding(), 1.5e18);
        assertEq(vault.idOutstanding(alice), 1.5e18);
        assertEq(vault.idHeadroom(alice), 0.3e18);

        // start, record an expense, deliver
        vm.startPrank(OP);
        vault.startWork(id);
        vault.recordExpense(id, 0.25e18, keccak256("receipt-1"));
        vault.submitDelivery(id, keccak256("deliverable"));
        vm.stopPrank();
        assertEq(vault.getJob(id).onchainExpenses, 0.25e18);

        // accept
        uint256 before = usdt.transferCount();
        vm.expectEmit(true, false, false, true, address(vault));
        emit JobVault.SettlementRecorded(id, true);
        vm.prank(CUST);
        vault.acceptDelivery(id);

        // Exactly one token movement: the rest of the price, vault -> operator.
        assertEq(usdt.transferCount(), before + 1);
        (address f0, address t0, uint256 a0) = usdt.transferLog(before);
        assertEq(f0, address(vault));
        assertEq(t0, OP);
        assertEq(a0, 1.5e18);

        // operator: 1.50 early + 1.50 at settlement = the whole 3.00 price
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(CUST), 0);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.idOutstanding(alice), 0);

        // records: the release stays on the job, and the accepted settlement is credited
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.Accepted));
        assertEq(vault.settledJobs(alice), 1);
        assertEq(vault.terminalAt(id), block.timestamp);
        (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
        assertEq(openAsk, 0);
        assertEq(released, 1.5e18);
        assertEq(asks, 1);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.pairCredited(alice, carol), 1);
        assertEq(vault.creditsGranted(carol), 1);
        assertEq(vault.advanceRate(alice), 5500);
        assertEq(vault.idLimit(alice), 2.3e18);
        assertEq(vault.idHeadroom(alice), 2.3e18);
    }

    function test_jobWithoutAdvance_operatorGetsEverything() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _deliver(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.settledJobs(alice), 1);
        // No release, so nothing to credit: the record does not move.
        assertEq(vault.repaidJobs(alice), 0);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.advanceRate(alice), 5000);
        assertEq(vault.idLimit(alice), 1.8e18);
    }

    function test_recordExpense_receiptRules() public {
        bytes32 a = _funded(OP, CUST, 3e18);
        bytes32 b = _funded(OP, CUST2, 3e18);
        vm.startPrank(OP);
        vault.startWork(a);
        vault.startWork(b);

        vm.expectRevert(JobVault.ZeroHash.selector);
        vault.recordExpense(a, 0.1e18, bytes32(0));

        bytes32 r = keccak256("receipt");
        vault.recordExpense(a, 0.1e18, r);
        assertTrue(vault.usedReceiptHashes(r));

        // The same receipt again, on the same job and on a different job.
        vm.expectRevert(JobVault.ReceiptAlreadyUsed.selector);
        vault.recordExpense(a, 0.1e18, r);
        vm.expectRevert(JobVault.ReceiptAlreadyUsed.selector);
        vault.recordExpense(b, 0.1e18, r);

        vm.expectRevert(JobVault.OverBudget.selector);
        vault.recordExpense(a, 3e18, keccak256("receipt-2"));
        vm.stopPrank();
    }

    function test_oneAdvancePerJob() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint256 p = _draw(id);
        assertEq(p, 1.5e18);

        // No second ask, and nothing left to release.
        vm.prank(OP);
        vm.expectRevert(JobVault.DuplicateAdvance.selector);
        vault.requestAdvance(id, 0.1e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.releaseAdvance(id, 1, 0.1e18, bytes32(0));

        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.askBlocker, 4);
        assertEq(q.releaseBlocker, 4);
        assertEq(q.released, p);
        assertEq(q.asks, 1);
        assertEq(usdt.balanceOf(OP), p);
    }

    function test_advanceIsMinOfRateHeadroomAndBudget() public {
        // rate binds: a new ID on a 3.00 job, min(1.50, 1.80, 3.00)
        bytes32 r = _funded(CUST2, CUST, 3e18);
        JobVault.AdvanceQuote memory q = vault.releasable(r);
        assertEq(q.byRate, 1.5e18);
        assertEq(q.headroom, 1.8e18);
        assertEq(q.budget, 3e18);
        assertEq(_draw(r), 1.5e18);

        // headroom binds: 50% of 4.00 = 2.00 against the 1.80 starter limit
        bytes32 a = _funded(OP, CUST, 4e18);
        q = vault.releasable(a);
        assertEq(q.byRate, 2e18);
        assertEq(q.headroom, 1.8e18);
        assertEq(_draw(a), 1.8e18);

        // budget binds
        bytes32 b = _create(OP2, CUST, 4e18, 0.5e18);
        _fund(b);
        q = vault.releasable(b);
        assertEq(q.byRate, 2e18);
        assertEq(q.budget, 0.5e18);
        assertEq(_draw(b), 0.5e18);

        // An ID with history: six credits give 80% and a 4.80 limit, so on a 5.00 job the
        // rate binds at 4.00.
        vault.setHistory(_id("erin"), 6, 0, 0);
        bytes32 c = _funded(CUST3, CUST, 5e18);
        q = vault.releasable(c);
        assertEq(q.rateBps, 8000);
        assertEq(q.headroom, 4.8e18);
        assertEq(_draw(c), 4e18);

        // The rate never passes 85%: at the 5 USDT launch job cap at most 4.25 is released early.
        vault.setHistory(_id("frank"), 40, 0, 0);
        bytes32 d = _funded(CUST_X, CUST, 5e18);
        q = vault.releasable(d);
        assertEq(q.rateBps, 8500);
        assertEq(q.headroom, 10e18);
        assertEq(_draw(d), 4.25e18);
    }

    function test_budgetBelowMinAdvance_reverts() public {
        bytes32 id = _create(OP, CUST, 3e18, 0.05e18);
        _fund(id);

        // releasable never reverts: it names the reason instead.
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.cap, 0.05e18);
        assertEq(q.askBlocker, 7);
        assertEq(q.releaseBlocker, 8);

        vm.prank(OP);
        vm.expectRevert(JobVault.AdvanceTooSmall.selector);
        vault.requestAdvance(id, 0.05e18, bytes32(0));
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.05e18));
        vault.requestAdvance(id, 0.1e18, bytes32(0));

        // A budget of 0 means no early release at all.
        bytes32 zero = _create(OP, CUST2, 3e18, 0);
        _fund(zero);
        q = vault.releasable(zero);
        assertEq(q.cap, 0);
        assertEq(q.askBlocker, 7);

        // The job itself still runs and settles in full.
        _deliver(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP), 3e18);
    }
}
