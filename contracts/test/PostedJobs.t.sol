// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";

/// Posted jobs: the customer escrows the price up front, any other Agent ID holder claims the
/// job, and from then on it runs like a created job. Covers the identity gate, the terms check,
/// the one-claim limit, the pool paid first on a posted job, and the cancel exit.
contract PostedJobsTest is Base {
    event JobPosted(bytes32 indexed jobId, address indexed customer, uint256 indexed customerId, uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline);
    event JobClaimed(bytes32 indexed jobId, address indexed operator, uint256 indexed operatorId);
    event JobIdentityBound(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId);
    event JobFunded(bytes32 indexed jobId, uint256 amount);
    event JobCancelled(bytes32 indexed jobId);

    function _post(address cust, uint256 pay, uint256 budget) internal returns (bytes32 id) {
        usdt.mint(cust, pay);
        vm.startPrank(cust);
        usdt.approve(address(vault), pay);
        id = vault.postJob(bytes32(++salt), pay, budget, TERMS, uint64(block.timestamp + 1 days));
        vm.stopPrank();
    }

    function _claim(address op, bytes32 id) internal {
        vm.prank(op);
        vault.claimJob(id, TERMS);
    }

    // ── Posting ──

    function test_post_escrowsExactlyThePrice_andLeavesTheOperatorEmpty() public {
        bytes32 s = bytes32(uint256(42));
        uint64 deadline = uint64(block.timestamp + 1 days);
        bytes32 expected = vault.derivePostedJobId(CUST, s);
        usdt.mint(CUST, 10e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 10e18);
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobPosted(expected, CUST, _id("carol"), 3e18, 1e18, TERMS, deadline);
        bytes32 id = vault.postJob(s, 3e18, 1e18, TERMS, deadline);
        vm.stopPrank();

        assertEq(id, expected);
        assertTrue(vault.posted(id));
        assertEq(usdt.balanceOf(address(vault)), 3e18);
        assertEq(usdt.balanceOf(CUST), 7e18);
        assertEq(vault.totalEscrowed(), 3e18);
        JobVault.Job memory j = vault.getJob(id);
        assertEq(uint8(j.status), uint8(JobVault.JobStatus.Posted));
        assertEq(j.customer, CUST);
        assertEq(j.operator, address(0));
        assertEq(j.customerId, _id("carol"));
        assertEq(j.operatorId, 0);
    }

    function test_postedIdNeverEqualsCreatedId() public view {
        bytes32 s = bytes32(uint256(1));
        assertTrue(vault.derivePostedJobId(OP, s) != vault.deriveJobId(OP, s));
    }

    function test_post_needsAgentId_beforeAnythingElse() public {
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.postJob(bytes32(0), 0, 0, bytes32(0), 0);
    }

    function test_post_sameLimitsAsCreate() public {
        uint64 dl = uint64(block.timestamp + 1 days);
        vm.startPrank(CUST);
        vm.expectRevert(JobVault.JobTooSmall.selector);
        vault.postJob(bytes32(uint256(1)), 1.99e18, 0, TERMS, dl);
        vm.expectRevert(JobVault.JobTooLarge.selector);
        vault.postJob(bytes32(uint256(1)), 5.01e18, 0, TERMS, dl);
        vm.expectRevert(JobVault.OverBudget.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3.01e18, TERMS, dl);
        vm.expectRevert(JobVault.ZeroHash.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3e18, bytes32(0), dl);
        vm.expectRevert(JobVault.InvalidDeadline.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3e18, TERMS, uint64(block.timestamp + 59 minutes));
        vm.expectRevert(JobVault.InvalidDeadline.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3e18, TERMS, uint64(block.timestamp + 7 days + 1));
        vm.stopPrank();
    }

    function test_post_sameSaltTwice_reverts() public {
        usdt.mint(CUST, 6e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 6e18);
        vault.postJob(bytes32(uint256(5)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.expectRevert(JobVault.JobExists.selector);
        vault.postJob(bytes32(uint256(5)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.stopPrank();
    }

    function test_post_blockedWhilePaused() public {
        vm.prank(SAFE);
        vault.setPaused(true);
        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
    }

    function test_postedJob_cannotBeFundedCancelledOrWorkedLikeACreatedOne() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.fund(id);
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.cancel(id);
        vm.prank(CUST);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.prank(OP);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.startWork(id);
        // Nothing to borrow against until someone claims it.
        vm.prank(OP);
        vm.expectRevert(FloatPool.JobNotFunded.selector);
        pool.requestAdvance(id);
    }

    // ── Claiming ──

    function test_claim_bindsTheOperator_andFundsTheJob() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobClaimed(id, OP, _id("alice"));
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobIdentityBound(id, _id("alice"), _id("carol"));
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobFunded(id, 3e18);
        _claim(OP, id);

        JobVault.Job memory j = vault.getJob(id);
        assertEq(uint8(j.status), uint8(JobVault.JobStatus.Funded));
        assertEq(j.operator, OP);
        assertEq(j.operatorId, _id("alice"));
        assertEq(vault.activeClaims(_id("alice")), 1);
        assertEq(vault.totalEscrowed(), 3e18); // escrow did not move again
        assertEq(usdt.balanceOf(address(vault)), 3e18);
    }

    function test_claim_needsAgentId_beforeAnythingElse() public {
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.claimJob(keccak256("no such job"), TERMS);
    }

    function test_claim_checks() public {
        bytes32 id = _post(CUST, 3e18, 3e18);

        vm.prank(OP);
        vm.expectRevert(JobVault.UnknownJob.selector);
        vault.claimJob(keccak256("no such job"), TERMS);

        vm.prank(OP);
        vm.expectRevert(JobVault.TermsMismatch.selector);
        vault.claimJob(id, keccak256("other terms"));

        // The customer cannot claim its own job, from any wallet holding the same Agent ID.
        vm.prank(CUST);
        vm.expectRevert(JobVault.SameAgentId.selector);
        vault.claimJob(id, TERMS);
        address carolsOtherWallet = address(0xC0C0);
        registry.setHandle(carolsOtherWallet, "carol");
        vm.prank(carolsOtherWallet);
        vm.expectRevert(JobVault.SameAgentId.selector);
        vault.claimJob(id, TERMS);

        _claim(OP, id);
        vm.prank(OP2);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.claimJob(id, TERMS);
    }

    function test_claim_afterDeadline_reverts() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.warp(block.timestamp + 1 days);
        vm.prank(OP);
        vm.expectRevert(JobVault.JobDeadlinePassed.selector);
        vault.claimJob(id, TERMS);
    }

    function test_claim_customerLostItsAgentId_reverts() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        registry.setHandle(CUST, "someone-else");
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.IdentityMismatch.selector, CUST));
        vault.claimJob(id, TERMS);
    }

    function test_claim_capLoweredSincePosting_reverts() public {
        bytes32 id = _post(CUST, 5e18, 5e18);
        vm.prank(SAFE);
        vault.setMaxJobPayment(4e18);
        vm.prank(OP);
        vm.expectRevert(JobVault.JobTooLarge.selector);
        vault.claimJob(id, TERMS);
    }

    function test_claim_blockedWhilePaused() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.prank(SAFE);
        vault.setPaused(true);
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.claimJob(id, TERMS);
    }

    function test_oneLiveClaimPerAgentId_freedBySettleOrRefund() public {
        bytes32 a = _post(CUST, 3e18, 3e18);
        bytes32 b = _post(CUST2, 3e18, 3e18);
        bytes32 c = _post(CUST3, 3e18, 3e18);
        _claim(OP, a);

        vm.prank(OP);
        vm.expectRevert(JobVault.ClaimLimit.selector);
        vault.claimJob(b, TERMS);

        // A second wallet of the same Agent ID shares the limit.
        address alicesOtherWallet = address(0xA11CE);
        registry.setHandle(alicesOtherWallet, "alice");
        vm.prank(alicesOtherWallet);
        vm.expectRevert(JobVault.ClaimLimit.selector);
        vault.claimJob(b, TERMS);

        // A created job does not count against it.
        _funded(OP, CUST2, 3e18);

        _deliver(a);
        _accept(a);
        assertEq(vault.activeClaims(_id("alice")), 0);
        _claim(OP, b);

        vm.prank(OP);
        vault.refund(b);
        assertEq(vault.activeClaims(_id("alice")), 0);
        _claim(OP, c);
        assertEq(vault.activeClaims(_id("alice")), 1);
    }

    // ── A posted job runs like any other ──

    /// The worked example on a posted job: 3 USDT, new operator, 1.50 advance. At acceptance the
    /// pool gets 1.53 first and the operator 1.47, and the operator's credit moves.
    function test_postedJob_fullPath_poolPaidFirst_creditMoves() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        _claim(OP, id);
        assertEq(_draw(id), 1.5e18);

        uint256 poolBefore = usdt.balanceOf(address(pool));
        _deliver(id);
        _accept(id);

        assertEq(usdt.balanceOf(address(pool)) - poolBefore, 1.53e18);
        assertEq(usdt.balanceOf(OP), 1.5e18 + 1.47e18);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(pool.advanceRate(_id("alice")), 5500);
        assertEq(vault.settledJobs(_id("alice")), 1);
    }

    function test_postedJob_refundedAfterAnAdvance_writesOffTheOperator() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        _claim(OP, id);
        _draw(id);
        vm.prank(OP);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(pool.advanceRate(_id("alice")), 3500);
        assertEq(pool.writtenOffPrincipal(_id("alice")), 1.5e18);
    }

    function test_postedJob_customerRefundsAnUndeliveredJobAfterTheDeadline() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        _claim(OP, id);
        vm.warp(block.timestamp + 1 days);
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(vault.activeClaims(_id("alice")), 0);
    }

    function test_postedJob_ineligibleCustomer_noAdvance() public {
        bytes32 id = _post(CUST_X, 3e18, 3e18);
        _claim(OP, id);
        vm.prank(OP);
        vm.expectRevert(FloatPool.CustomerNotAdvanceEligible.selector);
        pool.requestAdvance(id);
    }

    // ── Withdrawing an unclaimed job ──

    function test_cancelPosted_returnsTheEscrowToTheCustomer() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobCancelled(id);
        vm.prank(CUST);
        vault.cancelPosted(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.Cancelled));
        assertGt(vault.terminalAt(id), 0);

        vm.prank(OP);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.claimJob(id, TERMS);
    }

    function test_cancelPosted_whoMayCall() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.prank(OP);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.cancelPosted(id);
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.cancelPosted(id);

        // After the deadline the admin can return it, and the money still goes to the customer.
        vm.warp(block.timestamp + 1 days);
        vm.prank(SAFE);
        vault.cancelPosted(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(usdt.balanceOf(SAFE), 0);
    }

    function test_cancelPosted_onAClaimedJob_reverts() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        _claim(OP, id);
        vm.prank(CUST);
        vm.expectRevert(JobVault.InvalidStatus.selector);
        vault.cancelPosted(id);
    }

    function test_cancelPosted_worksPausedWithTheRegistryDown() public {
        bytes32 id = _post(CUST, 3e18, 3e18);
        vm.startPrank(SAFE);
        vault.setPaused(true);
        pool.setPaused(true);
        vm.stopPrank();
        registry.setBroken(true);
        vm.prank(CUST);
        vault.cancelPosted(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
    }

    function test_claimedPostedJob_exitsWorkPausedWithTheRegistryDown() public {
        bytes32 accepted = _post(CUST, 3e18, 3e18);
        _claim(OP, accepted);
        _draw(accepted);
        _deliver(accepted);
        bytes32 refunded = _post(CUST2, 3e18, 3e18);
        _claim(OP2, refunded);
        _draw(refunded);

        vm.startPrank(SAFE);
        vault.setPaused(true);
        pool.setPaused(true);
        vm.stopPrank();
        registry.setBroken(true);

        _accept(accepted);
        vm.prank(OP2);
        vault.refund(refunded);
        assertEq(vault.activeClaims(_id("alice")), 0);
        assertEq(vault.activeClaims(_id("bob")), 0);
        assertEq(vault.totalEscrowed(), 0);
    }
}
