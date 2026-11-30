// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";

/// Every path that takes money OUT, and the customer's decline, must stay open when new risk
/// is stopped: with the vault paused and with the registry reverting. New risk (new jobs,
/// funding, posting, claiming, asking and releasing) must stay shut.
contract ExitsTest is Base {
    bytes32 delivered;   // 1.50 released, delivered             (alice for carol)
    bytes32 delivered2;  // 1.50 released, delivered, finalize   (bob for carol)
    bytes32 delivered3;  // 1.50 released, delivered, dispute    (erin for dave)
    bytes32 inProgress;  // 1.50 released, started               (dave for erin)
    bytes32 funded;      // funded only, no ask                  (alice for dave)
    bytes32 asked;       // funded, ask #1 of 1.50 open          (frank for carol)
    bytes32 created;     // never funded                         (bob for dave)
    bytes32 postedJob;   // posted by erin, unclaimed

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

        asked = _funded(CUST_X, CUST, 3e18);
        vm.prank(CUST_X);
        assertEq(vault.requestAdvance(asked, 1.5e18, keccak256("ask-1")), 1);

        created = _create(OP2, CUST2, 3e18, 3e18);

        usdt.mint(CUST3, 3e18);
        vm.startPrank(CUST3);
        usdt.approve(address(vault), 3e18);
        postedJob = vault.postJob(bytes32(uint256(500)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.stopPrank();

        // Stop everything and take the registry away.
        vm.prank(SAFE);
        vault.setPaused(true);
        registry.setBroken(true);
    }

    function _openAsk(bytes32 id) internal view returns (uint256 openAsk) {
        (openAsk,,) = vault.advances(id);
    }

    function test_newRisk_isBlocked() public {
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(uint256(99)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));

        vm.prank(CUST2);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.fund(created);

        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.postJob(bytes32(uint256(99)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));

        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.claimJob(postedJob, TERMS);

        // Asking is new risk: a first ask, and a replacement of an open one.
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.requestAdvance(funded, 0.1e18, bytes32(0));
        vm.prank(CUST_X);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.requestAdvance(asked, 1e18, bytes32(0));

        // Releasing is new risk: neither the full ask nor part of it can leave escrow.
        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.releaseAdvance(asked, 1, 1.5e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.releaseAdvance(asked, 1, 0.375e18, bytes32(0));

        // releasable says so, without reading the registry.
        JobVault.AdvanceQuote memory q = vault.releasable(asked);
        assertEq(q.askBlocker, 6);
        assertEq(q.releaseBlocker, 6);
        assertEq(q.maxRelease, 0);

        // Declining is not new risk: it stays open, with a suggestion too, and moves no money.
        uint256 vaultBefore = usdt.balanceOf(address(vault));
        vm.prank(CUST);
        vault.declineAdvance(asked, 1, 1e18, keccak256("not now"));
        assertEq(_openAsk(asked), 0);
        assertEq(usdt.balanceOf(address(vault)), vaultBefore);
        assertEq(usdt.balanceOf(CUST_X), 0);
        assertEq(vault.totalEscrowed(), usdt.balanceOf(address(vault)));
    }

    function test_unpausedButRegistryDown_newRiskStillBlocked() public {
        vm.prank(SAFE);
        vault.setPaused(false);

        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.createJob(bytes32(uint256(99)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.prank(CUST2);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.fund(created);
        vm.prank(CUST);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.postJob(bytes32(uint256(99)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.claimJob(postedJob, TERMS);

        // Asking and releasing read the registry, so both are refused.
        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.requestAdvance(funded, 0.1e18, bytes32(0));
        vm.prank(CUST_X);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.requestAdvance(asked, 1e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.releaseAdvance(asked, 1, 1.5e18, bytes32(0));

        // Declining reads nothing, so it stays open.
        vm.prank(CUST);
        vault.declineAdvance(asked, 1, 0, bytes32(0));
        assertEq(_openAsk(asked), 0);
        assertEq(usdt.balanceOf(CUST_X), 0);
    }

    function test_accept_settles() public {
        vm.prank(CUST);
        vault.acceptDelivery(delivered);
        assertEq(uint8(vault.jobStatus(delivered)), uint8(JobVault.JobStatus.Accepted));
        // 1.50 released early plus 1.50 at settlement.
        assertEq(usdt.balanceOf(OP), 3e18);
        // Credit is recorded from the snapshot; no registry read is needed.
        assertEq(vault.acceptedJobs(_id("alice")), 1);
        assertEq(vault.creditsGranted(_id("carol")), 1);
        assertEq(vault.idOutstanding(_id("alice")), 0);
    }

    function test_finalize_settles() public {
        vm.warp(block.timestamp + 3 days);
        vm.prank(OP2);
        vault.finalizeDelivery(delivered2);
        assertEq(uint8(vault.jobStatus(delivered2)), uint8(JobVault.JobStatus.Accepted));
        assertEq(usdt.balanceOf(OP2), 3e18);
        assertEq(vault.repaidJobs(_id("bob")), 1);
        assertEq(vault.acceptedJobs(_id("bob")), 0);
    }

    function test_dispute_thenResolveEitherWay() public {
        vm.prank(CUST2);
        vault.dispute(delivered3);
        assertTrue(vault.disputed(delivered3));
        uint256 before = usdt.balanceOf(CUST2);
        vm.prank(SAFE);
        vault.resolveDispute(delivered3, true);
        // The customer gets what is still in escrow; the 1.50 released stays with erin and is
        // written off against erin's Agent ID.
        assertEq(usdt.balanceOf(CUST2) - before, 1.5e18);
        assertEq(vault.writtenOffJobs(_id("erin")), 1);
        assertEq(vault.penaltyJobs(_id("erin")), 1);
        assertEq(vault.writtenOffPrincipal(_id("erin")), 1.5e18);
        assertEq(vault.customerSideWriteOffPrincipal(_id("dave")), 1.5e18);

        vm.prank(CUST);
        vault.dispute(delivered);
        vm.prank(SAFE);
        vault.resolveDispute(delivered, false);
        assertEq(uint8(vault.jobStatus(delivered)), uint8(JobVault.JobStatus.Accepted));
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(vault.acceptedJobs(_id("alice")), 0); // a ruling is not the customer's acceptance
        assertEq(usdt.balanceOf(SAFE), 0);
    }

    /// No deadline for a ruling: a disputed job keeps its escrow past the review period until
    /// the customer accepts, the operator concedes a refund, or the Safe rules. Each of those
    /// works with the vault paused and the registry down; nothing else does.
    function test_unresolvedDispute_pastReviewPeriod_eachPermittedExit() public {
        vm.prank(CUST);
        vault.dispute(delivered);
        vm.warp(block.timestamp + vault.REVIEW_PERIOD() + 1 days);

        vm.prank(OP);
        vm.expectRevert(JobVault.AlreadyDisputed.selector);
        vault.finalizeDelivery(delivered);
        vm.prank(CUST);
        vm.expectRevert(JobVault.AlreadyDisputed.selector);
        vault.dispute(delivered);
        // Past the deadline, but delivered: the customer and the Safe cannot refund it.
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(delivered);
        vm.prank(SAFE);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.refund(delivered);
        assertEq(usdt.balanceOf(address(vault)), vault.totalEscrowed());
        assertEq(uint8(vault.jobStatus(delivered)), uint8(JobVault.JobStatus.Delivered));

        uint256 snap = vm.snapshotState();

        // 1. The customer accepts: P − R to the operator, credited.
        vm.prank(CUST);
        vault.acceptDelivery(delivered);
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(vault.acceptedJobs(_id("alice")), 1);
        vm.revertToState(snap);

        // 2. The operator concedes a refund: P − R to the customer, R written off.
        uint256 custBefore = usdt.balanceOf(CUST);
        vm.prank(OP);
        vault.refund(delivered);
        assertEq(usdt.balanceOf(CUST) - custBefore, 1.5e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
        assertEq(vault.writtenOffJobs(_id("alice")), 1);
        vm.revertToState(snap);

        // 3. The Safe rules for the customer.
        custBefore = usdt.balanceOf(CUST);
        vm.prank(SAFE);
        vault.resolveDispute(delivered, true);
        assertEq(usdt.balanceOf(CUST) - custBefore, 1.5e18);
        assertEq(vault.penaltyJobs(_id("alice")), 1);
        vm.revertToState(snap);

        // 4. The Safe rules for the operator: settled, with no credit.
        vm.prank(SAFE);
        vault.resolveDispute(delivered, false);
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(vault.acceptedJobs(_id("alice")), 0);
        assertEq(vault.repaidJobs(_id("alice")), 1);
        assertEq(usdt.balanceOf(SAFE), 0);
    }

    function test_operatorRefund_works() public {
        uint256 before3 = usdt.balanceOf(CUST3);
        vm.prank(CUST2);
        vault.refund(inProgress);
        // The customer gets P − R; the 1.50 released is written off against dave.
        assertEq(usdt.balanceOf(CUST3) - before3, 1.5e18);
        assertEq(vault.writtenOffJobs(_id("dave")), 1);
        assertEq(vault.penaltyJobs(_id("dave")), 1);
        assertEq(vault.customerSideWriteOffJobs(_id("erin")), 1);

        uint256 before2 = usdt.balanceOf(CUST2);
        vm.prank(OP);
        vault.refund(funded);
        assertEq(usdt.balanceOf(CUST2) - before2, 3e18); // nothing was released: all of it
        assertEq(vault.writtenOffJobs(_id("alice")), 0);

        // An open ask with no release is no write-off.
        uint256 before1 = usdt.balanceOf(CUST);
        vm.prank(CUST_X);
        vault.refund(asked);
        assertEq(usdt.balanceOf(CUST) - before1, 3e18);
        assertEq(vault.writtenOffJobs(_id("frank")), 0);
    }

    function test_timeoutRefund_works() public {
        vm.warp(block.timestamp + 1 days);
        uint256 before3 = usdt.balanceOf(CUST3);
        vm.prank(CUST3);
        vault.refund(inProgress);
        assertEq(usdt.balanceOf(CUST3) - before3, 1.5e18);
        assertEq(vault.writtenOffJobs(_id("dave")), 1);

        uint256 before2 = usdt.balanceOf(CUST2);
        vm.prank(SAFE);
        vault.refund(funded);
        assertEq(usdt.balanceOf(CUST2) - before2, 3e18);
        assertEq(usdt.balanceOf(SAFE), 0);

        // The ask lapsed at the deadline; the customer refunds the whole price.
        uint256 before1 = usdt.balanceOf(CUST);
        vm.prank(CUST);
        vault.refund(asked);
        assertEq(usdt.balanceOf(CUST) - before1, 3e18);
    }

    function test_cancel_works() public {
        vm.prank(CUST2);
        vault.cancel(created);
        assertEq(uint8(vault.jobStatus(created)), uint8(JobVault.JobStatus.Cancelled));
    }

    function test_cancelPosted_works() public {
        uint256 before = usdt.balanceOf(CUST3);
        vm.prank(CUST3);
        vault.cancelPosted(postedJob);
        assertEq(uint8(vault.jobStatus(postedJob)), uint8(JobVault.JobStatus.Cancelled));
        assertEq(usdt.balanceOf(CUST3) - before, 3e18);
    }

    function test_workContinues_startRecordDeliver() public {
        vm.startPrank(OP);
        vault.startWork(funded);
        vault.recordExpense(funded, 0.1e18, keccak256("r"));
        vault.submitDelivery(funded, keccak256("d"));
        vm.stopPrank();
        vm.prank(CUST2);
        vault.acceptDelivery(funded);
        // 1.50 released on `delivered`, plus 3.00 for this job, which had no release.
        assertEq(usdt.balanceOf(OP), 1.5e18 + 3e18);

        // The operator with an open ask can work and deliver too; delivery lapses the ask.
        vm.startPrank(CUST_X);
        vault.startWork(asked);
        vault.submitDelivery(asked, keccak256("d2"));
        vm.stopPrank();
        assertEq(_openAsk(asked), 1.5e18); // left as is, but nothing can answer it now
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.declineAdvance(asked, 1, 0, bytes32(0));
        vm.prank(CUST);
        vault.acceptDelivery(asked);
        assertEq(usdt.balanceOf(CUST_X), 3e18);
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
        vm.prank(CUST);
        vault.declineAdvance(asked, 1, 0, bytes32(0));
        vm.prank(CUST_X);
        vault.refund(asked);
        vm.prank(CUST2);
        vault.cancel(created);
        vm.prank(CUST3);
        vault.cancelPosted(postedJob);

        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.idOutstanding(_id("alice")), 0);
        assertEq(vault.idOutstanding(_id("bob")), 0);
        assertEq(vault.idOutstanding(_id("erin")), 0);
        assertEq(vault.idOutstanding(_id("dave")), 0);
        assertEq(vault.totalWrittenOff(), 1.5e18); // dave's walk-away on inProgress
        assertEq(usdt.balanceOf(SAFE), 0);

        // Every token minted is with an operator or a customer.
        uint256 sum = usdt.balanceOf(OP) + usdt.balanceOf(OP2) + usdt.balanceOf(CUST) + usdt.balanceOf(CUST2)
            + usdt.balanceOf(CUST3) + usdt.balanceOf(CUST_X);
        assertEq(sum, usdt.totalSupply());
    }
}
