// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";

contract FullPathTest is Base {
    event SettlementRecorded(bytes32 indexed jobId, bool explicitCustomerAcceptance);
    event JobIdentityBound(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId);

    function test_create_bindsIdentity_fundPullsExactlyThePrice_quoteRespectsBudget() public {
        bytes32 s = bytes32(uint256(7));
        vm.expectEmit(true, true, true, true, address(vault));
        emit JobIdentityBound(vault.deriveJobId(OP, s), _id("alice"), _id("carol"));
        vm.prank(OP);
        bytes32 id = vault.createJob(s, CUST, OP, 3e18, 1e18, TERMS, uint64(block.timestamp + 1 days));

        // An allowance larger than the price is fine: exactly the price is pulled.
        usdt.mint(CUST, 10e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 10e18);
        vault.fund(id);
        vm.stopPrank();
        assertEq(usdt.balanceOf(address(vault)), 3e18);
        assertEq(usdt.balanceOf(CUST), 7e18);
        assertEq(usdt.allowance(CUST, address(vault)), 7e18);
        assertEq(vault.totalEscrowed(), 3e18);

        // The 1.00 budget binds below 50% of 3.00.
        (uint256 qp, uint256 qf, uint16 qr) = pool.quoteAdvance(id);
        assertEq(qp, 1e18);
        assertEq(qf, 0.02e18);
        assertEq(qr, 5000);
    }

    /// The worked example from the requirements: a 3 USDT job for a new operator.
    /// Rate 50% gives 1.50, under the 1.80 starter limit. Fee 0.03. At acceptance the pool
    /// receives 1.53 and the operator 1.47, so the operator ends with 2.97 for the job.
    function test_fullPath_workedExample_poolPaidBeforeOperator() public {
        bytes32 id = _funded(OP, CUST, 3e18);

        (uint256 qp, uint256 qf, uint16 qr) = pool.quoteAdvance(id);
        assertEq(qp, 1.5e18);
        assertEq(qf, 0.03e18);
        assertEq(qr, 5000);

        // draw
        assertEq(_draw(id), 1.5e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
        assertEq(pool.totalOutstanding(), 1.5e18);
        assertEq(pool.idOutstanding(_id("alice")), 1.5e18);
        assertEq(pool.totalAssets(), SEED); // lending moves cash to receivable; assets unchanged

        // start, record an expense, deliver
        vm.startPrank(OP);
        vault.startWork(id);
        vault.recordExpense(id, 0.25e18, keccak256("receipt-1"));
        vault.submitDelivery(id, keccak256("deliverable"));
        vm.stopPrank();
        assertEq(vault.getJob(id).onchainExpenses, 0.25e18);

        // accept
        uint256 n = usdt.transferCount();
        vm.expectEmit(true, false, false, true, address(vault));
        emit SettlementRecorded(id, true);
        vm.prank(CUST);
        vault.acceptDelivery(id);

        // Exactly two token movements, in this order: vault -> pool, then vault -> operator.
        assertEq(usdt.transferCount(), n + 2);
        (address f0, address t0, uint256 a0) = usdt.transferLog(n);
        (address f1, address t1, uint256 a1) = usdt.transferLog(n + 1);
        assertEq(f0, address(vault));
        assertEq(t0, address(pool));
        assertEq(a0, 1.53e18);
        assertEq(f1, address(vault));
        assertEq(t1, OP);
        assertEq(a1, 1.47e18);

        // operator: 1.50 advance + 1.47 net = 2.97 for a 3.00 job
        assertEq(usdt.balanceOf(OP), 2.97e18);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(usdt.allowance(address(vault), address(pool)), 0);

        // pool books: fee 0.03, 20% (0.006) to the reserve, 0.024 to pool capital
        assertEq(pool.reserve(), 0.006e18);
        assertEq(pool.totalAssets(), SEED + 0.024e18);
        assertEq(pool.totalOutstanding(), 0);
        assertEq(pool.idOutstanding(_id("alice")), 0);
        assertEq(usdt.balanceOf(address(pool)), SEED + 0.03e18);

        // records
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.Accepted));
        assertEq(vault.settledJobs(_id("alice")), 1);
        assertEq(vault.terminalAt(id), block.timestamp);
        (,,,,, FloatPool.AdvanceStatus st, uint256 opId, uint256 custId) = pool.advances(id);
        assertEq(uint8(st), uint8(FloatPool.AdvanceStatus.Repaid));
        assertEq(opId, _id("alice"));
        assertEq(custId, _id("carol"));
    }

    function test_jobWithoutAdvance_operatorGetsEverything() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _deliver(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(pool.reserve(), 0);
        assertEq(vault.settledJobs(_id("alice")), 1);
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
        _draw(id);
        vm.prank(OP);
        vm.expectRevert(FloatPool.DuplicateAdvance.selector);
        pool.requestAdvance(id);
    }

    function test_advanceIsMinOfRateHeadroomCapAndBudget() public {
        // headroom binds: 50% of 4.00 = 2.00, starter limit 1.80
        bytes32 a = _funded(OP, CUST, 4e18);
        assertEq(_draw(a), 1.8e18);

        // budget binds
        bytes32 b = _create(OP2, CUST, 4e18, 0.5e18);
        _fund(b);
        assertEq(_draw(b), 0.5e18);

        // maxAdvance binds: an ID with history, 5.00 job, cap 2.00
        pool.setHistory(_id("erin"), 6, 0, 0); // rate 80%, limit 4.80
        bytes32 c = _funded(CUST3, CUST, 5e18);
        assertEq(_draw(c), 2e18);
    }

    function test_budgetBelowMinAdvance_reverts() public {
        bytes32 id = _create(OP, CUST, 3e18, 0.05e18);
        _fund(id);
        vm.prank(OP);
        vm.expectRevert(FloatPool.AdvanceTooSmall.selector);
        pool.requestAdvance(id);
        vm.expectRevert(FloatPool.AdvanceTooSmall.selector);
        pool.quoteAdvance(id);
    }

    function test_perIdExposureCap() public {
        // Shrink the pool to 10: one ID may hold at most 1.00 (10%).
        vm.prank(SAFE);
        pool.withdraw(90e18, SAFE, SAFE);
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP);
        vm.expectRevert(FloatPool.CapExceeded.selector);
        pool.requestAdvance(id);

        // With a 1.00 budget the same ID fits exactly.
        bytes32 id2 = _create(OP, CUST, 3e18, 1e18);
        _fund(id2);
        assertEq(_draw(id2), 1e18);
    }

    function test_insufficientIdleCash() public {
        vm.prank(SAFE);
        pool.withdraw(99e18, SAFE, SAFE);
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP);
        vm.expectRevert(FloatPool.InsufficientLiquidity.selector);
        pool.requestAdvance(id);
    }
}
