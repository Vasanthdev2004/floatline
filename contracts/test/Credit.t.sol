// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";

/// The Agent ID record, kept by JobVault: the rate, the limit and the headroom, and when a
/// settled job with an early release counts as a credit.
contract CreditTest is Base {
    event CreditRepaymentRecorded(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, bool credited);
    event RateChanged(uint256 indexed agentId, uint16 newRateBps);

    uint256 alice;

    function setUp() public override {
        super.setUp();
        alice = _id("alice");
    }

    function test_newId_startsAt50Percent_and180Limit() public view {
        JobVault.Credit memory c = vault.creditOf(OP);
        assertEq(c.agentId, alice);
        assertEq(c.rateBps, 5000);
        assertEq(c.grossLimit, 1.8e18);
        assertEq(c.headroom, 1.8e18);
        assertEq(c.creditedRepayments, 0);
        assertEq(c.writeOffs, 0);
        assertEq(c.outstanding, 0);
        assertEq(c.lostPrincipal, 0);
    }

    function test_creditOf_nonHolder_isAllZero() public view {
        JobVault.Credit memory c = vault.creditOf(NOBODY);
        assertEq(c.agentId, 0);
        assertEq(c.rateBps, 0);
        assertEq(c.grossLimit, 0);
        assertEq(c.headroom, 0);
    }

    function test_acceptedRepayment_addsFivePoints_andHalfADollarOfLimit() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 1.5e18);
        _deliver(id);

        vm.expectEmit(true, true, true, true, address(vault));
        emit CreditRepaymentRecorded(id, alice, _id("carol"), true);
        vm.expectEmit(true, false, false, true, address(vault));
        emit RateChanged(alice, 5500);
        _accept(id);

        assertEq(vault.advanceRate(alice), 5500);
        assertEq(vault.idLimit(alice), 2.3e18);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.pairCredited(alice, _id("carol")), 1);
        assertEq(vault.creditsGranted(_id("carol")), 1);
        assertEq(vault.creditOf(OP).creditedRepayments, 1);
    }

    function test_oneCreditPerOperatorCustomerPair() public {
        _cycle(OP, CUST, 3e18);
        assertEq(vault.acceptedJobs(alice), 1);

        // A second accepted job with the same customer is recorded as settled, with no credit.
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 1.65e18); // 55% of 3.00
        _deliver(id);
        vm.expectEmit(true, true, true, true, address(vault));
        emit CreditRepaymentRecorded(id, alice, _id("carol"), false);
        _accept(id);

        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.repaidJobs(alice), 2);
        assertEq(vault.advanceRate(alice), 5500);
        assertEq(vault.pairCredited(alice, _id("carol")), 1);
        // The customer granted one credit, not two.
        assertEq(vault.creditsGranted(_id("carol")), 1);
    }

    function test_noCredit_belowOneUsdtPrincipal() public {
        bytes32 id = _create(OP, CUST, 3e18, 1e18 - 1);
        _fund(id);
        assertEq(_draw(id), 1e18 - 1); // bound by the budget
        _deliver(id);
        _accept(id);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.advanceRate(alice), 5000);
        // The pair and the customer's allowance of credits are still unused, so a later job
        // with this customer and a release of 1 USDT or more can still be credited.
        assertEq(vault.pairCredited(alice, _id("carol")), 0);
        assertEq(vault.creditsGranted(_id("carol")), 0);
    }

    function test_credit_atExactlyOneUsdtPrincipal() public {
        bytes32 id = _create(OP, CUST, 3e18, 1e18);
        _fund(id);
        assertEq(_draw(id), 1e18);
        _deliver(id);
        _accept(id);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.creditsGranted(_id("carol")), 1);
    }

    function test_noCredit_fromFinalizeDelivery() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);
        vm.warp(block.timestamp + 3 days);
        vm.prank(OP);
        vault.finalizeDelivery(id);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.advanceRate(alice), 5000);
        assertEq(vault.creditsGranted(_id("carol")), 0);
    }

    function test_noCredit_fromDisputeResolvedAsSettle() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);
        vm.prank(CUST);
        vault.dispute(id);
        vm.prank(SAFE);
        vault.resolveDispute(id, false);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.writtenOffJobs(alice), 0);
        assertEq(vault.penaltyJobs(alice), 0);
        assertEq(vault.creditsGranted(_id("carol")), 0);
    }

    function test_noCredit_fromJobWithoutAdvance() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _deliver(id);
        _accept(id);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.repaidJobs(alice), 0);
        assertEq(vault.settledJobs(alice), 1);
        assertEq(vault.creditsGranted(_id("carol")), 0);
    }

    /// One credit per operator-customer pair. Three customers take an operator to 65% and a
    /// 3.30 limit, and repeat jobs with the same three add nothing.
    function test_threeCustomers_reach65Percent_and330() public {
        _cycle(OP, CUST, 3e18);
        assertEq(vault.advanceRate(alice), 5500);
        assertEq(vault.idLimit(alice), 2.3e18);
        _cycle(OP, CUST2, 3e18);
        assertEq(vault.advanceRate(alice), 6000);
        assertEq(vault.idLimit(alice), 2.8e18);
        _cycle(OP, CUST3, 3e18);
        assertEq(vault.advanceRate(alice), 6500);
        assertEq(vault.idLimit(alice), 3.3e18);

        // More jobs with the same three customers change nothing.
        _cycle(OP, CUST, 3e18);
        _cycle(OP, CUST2, 3e18);
        _cycle(OP, CUST3, 3e18);
        assertEq(vault.advanceRate(alice), 6500);
        assertEq(vault.idLimit(alice), 3.3e18);
        assertEq(vault.acceptedJobs(alice), 3);
        assertEq(vault.repaidJobs(alice), 6);
        assertEq(vault.settledJobs(alice), 6);
        assertEq(vault.creditsGranted(_id("carol")), 1);
        assertEq(vault.creditsGranted(_id("dave")), 1);
        assertEq(vault.creditsGranted(_id("erin")), 1);
    }

    /// There is no list of approved customers: any Agent ID holder that funds a job, releases
    /// at least 1 USDT and accepts the delivery can grant a credit.
    function test_anyHolderCustomer_canGrantACredit() public {
        uint256 frank = _id("frank");
        assertEq(_cycle(OP, CUST_X, 3e18), 1.5e18);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.pairCredited(alice, frank), 1);
        assertEq(vault.creditsGranted(frank), 1);
        assertEq(vault.advanceRate(alice), 5500);
    }

    function test_rateClamps_atFloorAndCap() public {
        // Cap: 7 credits reach 85%, more stay there.
        vault.setHistory(alice, 7, 0, 0);
        assertEq(vault.advanceRate(alice), 8500);
        vault.setHistory(alice, 200, 0, 0);
        assertEq(vault.advanceRate(alice), 8500);

        // Floor: 50 − 15 = 35, then 30, and it saturates instead of going negative.
        vault.setHistory(alice, 0, 1, 0);
        assertEq(vault.advanceRate(alice), 3500);
        vault.setHistory(alice, 0, 2, 0);
        assertEq(vault.advanceRate(alice), 3000);
        vault.setHistory(alice, 0, 1000, 0);
        assertEq(vault.advanceRate(alice), 3000);
        vault.setHistory(alice, 3, 100, 0);
        assertEq(vault.advanceRate(alice), 3000);
        vault.setHistory(alice, type(uint32).max, type(uint32).max, 0);
        assertEq(vault.advanceRate(alice), 3000);
    }

    /// Growth is capped at 85% before penalties come off, so a penalty always lowers a rate
    /// above the floor: max(3000, min(8500, 5000 + 500·credits) − 1500·penalties).
    function test_tenCreditsThenOnePenalty_gives70Percent() public {
        vault.setHistory(alice, 10, 1, 0);
        assertEq(vault.advanceRate(alice), 7000); // not min(8500, 10000 − 1500)
        vault.setHistory(alice, 10, 2, 0);
        assertEq(vault.advanceRate(alice), 5500);
        vault.setHistory(alice, 7, 1, 0);
        assertEq(vault.advanceRate(alice), 7000);
        vault.setHistory(alice, 6, 1, 0);
        assertEq(vault.advanceRate(alice), 6500);

        // Write-offs under 1 USDT are counted but are not penalties: the rate does not move.
        vault.setHistory(alice, 10, 5, 0, 0);
        assertEq(vault.advanceRate(alice), 8500);
        assertEq(vault.creditOf(OP).writeOffs, 5);
        vault.setHistory(alice, 10, 5, 1, 0);
        assertEq(vault.advanceRate(alice), 7000);
    }

    function test_limitCaps_atTenUsdt() public {
        vault.setHistory(alice, 16, 0, 0);
        assertEq(vault.idLimit(alice), 9.8e18);
        vault.setHistory(alice, 17, 0, 0);
        assertEq(vault.idLimit(alice), 10e18);
        vault.setHistory(alice, 500, 0, 0);
        assertEq(vault.idLimit(alice), 10e18);
        // Penalties never lower the limit.
        vault.setHistory(alice, 17, 3, 0);
        assertEq(vault.idLimit(alice), 10e18);
    }

    function test_headroom_countsOutstanding() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id); // 1.50 released, job still open
        assertEq(vault.idHeadroom(alice), 0.3e18);
        assertEq(vault.creditOf(OP).outstanding, 1.5e18);
        assertEq(vault.creditOf(OP).headroom, 0.3e18);

        // A second job while the first is open gets only what is left.
        bytes32 id2 = _funded(OP, CUST2, 3e18);
        assertEq(vault.releasable(id2).cap, 0.3e18);
        assertEq(_draw(id2), 0.3e18);
        assertEq(vault.idHeadroom(alice), 0);
        assertEq(vault.idOutstanding(alice), 1.8e18);
    }
}
