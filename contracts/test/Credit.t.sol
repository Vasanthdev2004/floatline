// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {FloatPool} from "../src/FloatPool.sol";

contract CreditTest is Base {
    event CreditRepaymentRecorded(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, bool credited);
    event RateChanged(uint256 indexed agentId, uint16 newRateBps);

    uint256 alice;

    function setUp() public override {
        super.setUp();
        alice = _id("alice");
    }

    function test_newId_startsAt50Percent_and180Limit() public view {
        FloatPool.Credit memory c = pool.creditOf(OP);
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
        FloatPool.Credit memory c = pool.creditOf(NOBODY);
        assertEq(c.agentId, 0);
        assertEq(c.rateBps, 0);
        assertEq(c.grossLimit, 0);
    }

    function test_acceptedRepayment_addsFivePoints_andHalfADollarOfLimit() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);

        vm.expectEmit(true, true, true, true, address(pool));
        emit CreditRepaymentRecorded(id, alice, _id("carol"), true);
        vm.expectEmit(true, false, false, true, address(pool));
        emit RateChanged(alice, 5500);
        _accept(id);

        assertEq(pool.advanceRate(alice), 5500);
        assertEq(pool.idLimit(alice), 2.3e18);
        assertEq(pool.acceptedJobs(alice), 1);
        assertEq(pool.repaidJobs(alice), 1);
        assertEq(pool.pairCredited(alice, _id("carol")), 1);
    }

    function test_oneCreditPerOperatorCustomerPair() public {
        _cycle(OP, CUST, 3e18);
        assertEq(pool.acceptedJobs(alice), 1);

        // A second accepted job with the same customer repays but earns nothing.
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 1.65e18); // 55% of 3.00
        _deliver(id);
        vm.expectEmit(true, true, true, true, address(pool));
        emit CreditRepaymentRecorded(id, alice, _id("carol"), false);
        _accept(id);

        assertEq(pool.acceptedJobs(alice), 1);
        assertEq(pool.repaidJobs(alice), 2);
        assertEq(pool.advanceRate(alice), 5500);
        assertEq(pool.pairCredited(alice, _id("carol")), 1);
    }

    function test_noCredit_belowOneUsdtPrincipal() public {
        bytes32 id = _create(OP, CUST, 3e18, 1e18 - 1);
        _fund(id);
        assertEq(_draw(id), 1e18 - 1);
        _deliver(id);
        _accept(id);
        assertEq(pool.acceptedJobs(alice), 0);
        assertEq(pool.repaidJobs(alice), 1);
        assertEq(pool.advanceRate(alice), 5000);
        // The pair is still unused, so a later full-size job with this customer can earn it.
        assertEq(pool.pairCredited(alice, _id("carol")), 0);
    }

    function test_credit_atExactlyOneUsdtPrincipal() public {
        bytes32 id = _create(OP, CUST, 3e18, 1e18);
        _fund(id);
        assertEq(_draw(id), 1e18);
        _deliver(id);
        _accept(id);
        assertEq(pool.acceptedJobs(alice), 1);
    }

    function test_noCredit_fromFinalizeDelivery() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);
        vm.warp(block.timestamp + 3 days);
        vm.prank(OP);
        vault.finalizeDelivery(id);
        assertEq(pool.acceptedJobs(alice), 0);
        assertEq(pool.repaidJobs(alice), 1);
        assertEq(pool.advanceRate(alice), 5000);
    }

    function test_noCredit_fromDisputeResolvedAsSettle() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id);
        _deliver(id);
        vm.prank(CUST);
        vault.dispute(id);
        vm.prank(SAFE);
        vault.resolveDispute(id, false);
        assertEq(pool.acceptedJobs(alice), 0);
        assertEq(pool.repaidJobs(alice), 1);
        assertEq(pool.writtenOffJobs(alice), 0);
    }

    function test_noCredit_fromJobWithoutAdvance() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _deliver(id);
        _accept(id);
        assertEq(pool.acceptedJobs(alice), 0);
        assertEq(pool.repaidJobs(alice), 0);
        assertEq(vault.settledJobs(alice), 1);
    }

    /// The pilot ceiling: one credit per eligible customer. Three customers take an operator
    /// to 65% and a 3.30 limit, and no further.
    function test_threeEligibleCustomers_reach65Percent_and330() public {
        _cycle(OP, CUST, 3e18);
        assertEq(pool.advanceRate(alice), 5500);
        assertEq(pool.idLimit(alice), 2.3e18);
        _cycle(OP, CUST2, 3e18);
        assertEq(pool.advanceRate(alice), 6000);
        assertEq(pool.idLimit(alice), 2.8e18);
        _cycle(OP, CUST3, 3e18);
        assertEq(pool.advanceRate(alice), 6500);
        assertEq(pool.idLimit(alice), 3.3e18);

        // More jobs with the same three customers change nothing.
        _cycle(OP, CUST, 3e18);
        _cycle(OP, CUST2, 3e18);
        _cycle(OP, CUST3, 3e18);
        assertEq(pool.advanceRate(alice), 6500);
        assertEq(pool.idLimit(alice), 3.3e18);
        assertEq(pool.acceptedJobs(alice), 3);
        assertEq(pool.repaidJobs(alice), 6);
    }

    function test_rateClamps_atFloorAndCap() public {
        // Cap: 7 credits reach 85%, more stay there.
        pool.setHistory(alice, 7, 0, 0);
        assertEq(pool.advanceRate(alice), 8500);
        pool.setHistory(alice, 200, 0, 0);
        assertEq(pool.advanceRate(alice), 8500);

        // Floor: 50 − 15 = 35, then 30, and it saturates instead of going negative.
        pool.setHistory(alice, 0, 1, 0);
        assertEq(pool.advanceRate(alice), 3500);
        pool.setHistory(alice, 0, 2, 0);
        assertEq(pool.advanceRate(alice), 3000);
        pool.setHistory(alice, 0, 1000, 0);
        assertEq(pool.advanceRate(alice), 3000);
        pool.setHistory(alice, 3, 100, 0);
        assertEq(pool.advanceRate(alice), 3000);
    }

    function test_limitCaps_atTenUsdt() public {
        pool.setHistory(alice, 16, 0, 0);
        assertEq(pool.idLimit(alice), 9.8e18);
        pool.setHistory(alice, 17, 0, 0);
        assertEq(pool.idLimit(alice), 10e18);
        pool.setHistory(alice, 500, 0, 0);
        assertEq(pool.idLimit(alice), 10e18);
    }

    function test_headroom_countsOutstanding() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _draw(id); // 1.50 open
        assertEq(pool.idHeadroom(alice), 0.3e18);
        assertEq(pool.creditOf(OP).outstanding, 1.5e18);

        // A second job while the first is open gets only what is left.
        bytes32 id2 = _funded(OP, CUST2, 3e18);
        assertEq(_draw(id2), 0.3e18);
        assertEq(pool.idHeadroom(alice), 0);
    }
}
