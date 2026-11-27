// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";

contract IdentityTest is Base {
    uint64 deadline;

    function setUp() public override {
        super.setUp();
        deadline = uint64(block.timestamp + 1 days);
    }

    // ── createJob gate ──

    function test_nonHolderOperator_getsAgentIdRequired_beforeAnyOtherError() public {
        // Every argument is also invalid; the identity error still comes first.
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.createJob(bytes32(0), address(0), NOBODY, 0, 1, bytes32(0), 0);
    }

    function test_nonHolderOperator_validArgs_reverts() public {
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.createJob(bytes32(uint256(1)), CUST, NOBODY, 3e18, 3e18, TERMS, deadline);
    }

    function test_nonHolderCustomer_reverts() public {
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        vault.createJob(bytes32(uint256(1)), NOBODY, OP, 3e18, 3e18, TERMS, deadline);
    }

    function test_callerMustBeOperator_adminCannotCreate() public {
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, deadline);
    }

    function test_sameAgentIdOnBothSides_rejected() public {
        // Same wallet on both sides.
        vm.prank(OP);
        vm.expectRevert(JobVault.SameAgentId.selector);
        vault.createJob(bytes32(uint256(1)), OP, OP, 3e18, 3e18, TERMS, deadline);

        // Two wallets reporting the same handle are the same Agent ID.
        address twin = address(0x7717);
        registry.setHandle(twin, "alice");
        vm.prank(OP);
        vm.expectRevert(JobVault.SameAgentId.selector);
        vault.createJob(bytes32(uint256(1)), twin, OP, 3e18, 3e18, TERMS, deadline);
    }

    function test_registryDown_createReverts_registryUnavailable() public {
        registry.setBroken(true);
        vm.prank(OP);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, deadline);
    }

    function test_createJob_argumentChecks_inOrder() public {
        vm.startPrank(OP);
        vm.expectRevert(JobVault.ZeroAddress.selector);
        vault.createJob(bytes32(uint256(1)), address(0), OP, 3e18, 3e18, TERMS, deadline);
        vm.expectRevert(JobVault.JobTooSmall.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 2e18 - 1, 1e18, TERMS, deadline);
        vm.expectRevert(JobVault.JobTooLarge.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, MAX_JOB + 1, 1e18, TERMS, deadline);
        vm.expectRevert(JobVault.OverBudget.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18 + 1, TERMS, deadline);
        vm.expectRevert(JobVault.ZeroHash.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, bytes32(0), deadline);
        vm.expectRevert(JobVault.InvalidDeadline.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 hours - 1));
        vm.expectRevert(JobVault.InvalidDeadline.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 7 days + 1));
        // Boundaries are inclusive.
        vault.createJob(bytes32(uint256(1)), CUST, OP, 2e18, 0, TERMS, uint64(block.timestamp + 1 hours));
        vault.createJob(bytes32(uint256(2)), CUST, OP, MAX_JOB, MAX_JOB, TERMS, uint64(block.timestamp + 7 days));
        vm.stopPrank();
    }

    // ── job ID and Agent ID derivation ──

    function test_jobId_isDerived_andUnique() public {
        bytes32 s = bytes32(uint256(42));
        bytes32 expected = keccak256(abi.encode(block.chainid, address(vault), OP, s));
        assertEq(vault.deriveJobId(OP, s), expected);

        vm.prank(OP);
        bytes32 id = vault.createJob(s, CUST, OP, 3e18, 3e18, TERMS, deadline);
        assertEq(id, expected);

        vm.prank(OP);
        vm.expectRevert(JobVault.JobExists.selector);
        vault.createJob(s, CUST2, OP, 3e18, 3e18, TERMS, deadline);

        // Another operator with the same salt gets a different job: nobody can squat an ID.
        vm.prank(OP2);
        bytes32 id2 = vault.createJob(s, CUST, OP2, 3e18, 3e18, TERMS, deadline);
        assertTrue(id2 != id);
    }

    function test_agentId_isHashOfRawHandle_andSnapshotted() public {
        assertEq(vault.agentIdOf(OP), uint256(keccak256(bytes("alice"))));
        assertEq(pool.agentIdOf(CUST), uint256(keccak256(bytes("carol"))));
        assertEq(vault.agentIdOf(NOBODY), 0);

        // No ".ai" suffix and no case folding: these are different IDs.
        assertTrue(_id("alice") != _id("alice.ai"));
        assertTrue(_id("alice") != _id("Alice"));

        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        JobVault.Job memory j = vault.getJob(id);
        assertEq(j.operatorId, _id("alice"));
        assertEq(j.customerId, _id("carol"));
        (address c, address o, uint256 cid, uint256 oid) = vault.jobParties(id);
        assertEq(c, CUST);
        assertEq(o, OP);
        assertEq(cid, _id("carol"));
        assertEq(oid, _id("alice"));
    }

    function test_jobStatus_unknownJob_reverts() public {
        vm.expectRevert(JobVault.UnknownJob.selector);
        vault.jobStatus(bytes32(uint256(999)));
    }

    // ── identity must still match at fund ──

    function test_fund_changedCustomerIdentity_rejected() public {
        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        registry.setHandle(CUST, "carol2");
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        vm.expectRevert(abi.encodeWithSelector(JobVault.IdentityMismatch.selector, CUST));
        vault.fund(id);
        vm.stopPrank();
    }

    function test_fund_changedOperatorIdentity_rejected() public {
        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        registry.setHandle(OP, "alice2");
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        vm.expectRevert(abi.encodeWithSelector(JobVault.IdentityMismatch.selector, OP));
        vault.fund(id);
        vm.stopPrank();
    }

    function test_fund_customerLostAgentId_rejected() public {
        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        registry.clear(CUST);
        vm.prank(CUST);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, CUST));
        vault.fund(id);
    }

    function test_fund_afterDeadline_rejected() public {
        bytes32 id = _create(OP, CUST, 3e18, 3e18);
        vm.warp(block.timestamp + 1 days);
        vm.prank(CUST);
        vm.expectRevert(JobVault.JobDeadlinePassed.selector);
        vault.fund(id);
    }

    function test_fund_capLoweredSinceCreation_rejected() public {
        bytes32 id = _create(OP, CUST, 5e18, 5e18);
        vm.prank(SAFE);
        vault.setMaxJobPayment(4e18);
        vm.prank(CUST);
        vm.expectRevert(JobVault.JobTooLarge.selector);
        vault.fund(id);
    }

    // ── identity at requestAdvance ──

    function test_requestAdvance_nonHolder_getsAgentIdRequiredFirst() public {
        // Unknown job, wrong caller: the identity error still comes first.
        vm.prank(NOBODY);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        pool.requestAdvance(bytes32(uint256(999)));
    }

    function test_requestAdvance_changedOperatorIdentity_rejected() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        registry.setHandle(OP, "alice2");
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(FloatPool.IdentityMismatch.selector, OP));
        pool.requestAdvance(id);
    }

    function test_requestAdvance_changedCustomerIdentity_rejected() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        registry.setHandle(CUST, "carol2");
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(FloatPool.IdentityMismatch.selector, CUST));
        pool.requestAdvance(id);
    }

    function test_requestAdvance_onlyJobOperator() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP2);
        vm.expectRevert(FloatPool.NotTreasury.selector);
        pool.requestAdvance(id);
    }

    function test_requestAdvance_afterDeadline_rejected() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.warp(block.timestamp + 1 days);
        vm.prank(OP);
        vm.expectRevert(FloatPool.JobDeadlinePassed.selector);
        pool.requestAdvance(id);
    }

    function test_requestAdvance_afterStartWork_rejected() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.prank(OP);
        vault.startWork(id);
        vm.prank(OP);
        vm.expectRevert(FloatPool.JobNotFunded.selector);
        pool.requestAdvance(id);
    }

    /// A written-off operator cannot reset by moving its Agent ID to a fresh wallet: the
    /// history is keyed by the ID, not the address.
    function test_writeOffFollowsAgentId_acrossWallets() public {
        _loss(OP, CUST, 3e18); // 1.5 lost on "alice"
        address fresh = address(0xF4E5);
        registry.clear(OP);
        registry.setHandle(fresh, "alice");

        FloatPool.Credit memory c = pool.creditOf(fresh);
        assertEq(c.agentId, _id("alice"));
        assertEq(c.writeOffs, 1);
        assertEq(c.rateBps, 3500);
        assertEq(c.lostPrincipal, 1.5e18);
        assertEq(c.headroom, 0.3e18);
        assertEq(pool.creditOf(OP).agentId, 0);
    }
}
