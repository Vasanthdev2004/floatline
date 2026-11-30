// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";

contract SixDecimalToken {
    uint8 public constant decimals = 6;
}

/// Starts from a bare deployment (not capped, still paused) to test the fail-closed defaults
/// and every admin power in PERMISSIONS. JobVault is the only contract.
contract AdminTest is Test {
    MockUSDT usdt;
    MockRegistry registry;
    JobVault vault;

    address constant SAFE = address(0x5AFE);
    address constant OP = address(0x0901);
    address constant CUST = address(0xC001);
    address constant STRANGER = address(0x57A);
    bytes32 constant TERMS = keccak256("terms");

    function setUp() public {
        usdt = new MockUSDT();
        registry = new MockRegistry();
        registry.setHandle(OP, "alice");
        registry.setHandle(CUST, "carol");
        vault = new JobVault(address(usdt), address(registry), SAFE);
    }

    /// The launch runbook's two Safe transactions, then one funded job between OP and CUST.
    function _liveFundedJob() internal returns (bytes32 id) {
        vm.startPrank(SAFE);
        vault.setMaxJobPayment(5e18);
        vault.setPaused(false);
        vm.stopPrank();

        vm.prank(OP);
        id = vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        vault.fund(id);
        vm.stopPrank();
    }

    // ── constructor ──

    function test_deploysPaused_uncapped_withSafeAsAdmin() public view {
        assertEq(vault.admin(), SAFE);
        assertEq(vault.pendingAdmin(), address(0));
        assertEq(vault.adminTransferAcceptableAt(), 0);
        assertTrue(vault.paused());
        assertEq(vault.maxJobPayment(), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.totalWrittenOff(), 0);
        assertEq(address(vault.asset()), address(usdt));
        assertEq(address(vault.registry()), address(registry));
        // The deployer gets nothing: it is not the admin and holds no tokens.
        assertTrue(vault.admin() != address(this));
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    function test_constructor_rejectsNon18DecimalToken() public {
        address six = address(new SixDecimalToken());
        vm.expectRevert(JobVault.InvalidAssetDecimals.selector);
        new JobVault(six, address(registry), SAFE);
    }

    function test_constructor_rejectsZeroAdmin_andCodelessRegistry() public {
        vm.expectRevert(JobVault.ZeroAddress.selector);
        new JobVault(address(usdt), address(registry), address(0));
        vm.expectRevert(JobVault.ZeroAddress.selector);
        new JobVault(address(0), address(registry), SAFE);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        new JobVault(address(usdt), address(0xdead), SAFE);
    }

    function test_immutableLimits() public view {
        // Job limits
        assertEq(vault.MIN_JOB_PAYMENT(), 2e18);
        assertEq(vault.MAX_JOB_PAYMENT(), 20e18);
        assertEq(vault.MIN_DEADLINE_DELAY(), 1 hours);
        assertEq(vault.MAX_DEADLINE_DELAY(), 7 days);
        assertEq(vault.REVIEW_PERIOD(), 3 days);
        assertEq(vault.ADMIN_TRANSFER_DELAY(), 2 days);
        assertEq(vault.MAX_ACTIVE_CLAIMS(), 1);
        // Rate curve
        assertEq(vault.BASE_BPS(), 5000);
        assertEq(vault.GROWTH_BPS(), 500);
        assertEq(vault.PENALTY_BPS(), 1500);
        assertEq(vault.FLOOR_BPS(), 3000);
        assertEq(vault.CAP_BPS(), 8500);
        // Per-ID limit and amounts
        assertEq(vault.STARTER_LIMIT(), 1.8e18);
        assertEq(vault.LIMIT_STEP(), 0.5e18);
        assertEq(vault.MAX_ID_LIMIT(), 10e18);
        assertEq(vault.MIN_ADVANCE(), 0.1e18);
        assertEq(vault.MIN_CREDIT_PRINCIPAL(), 1e18);
        assertEq(vault.PAIR_CREDIT_CAP(), 1);
        // Negotiation
        assertEq(vault.MAX_ASKS(), 3);
        assertEq(vault.MIN_RELEASE_BPS(), 2500);
        assertEq(vault.MAX_CREDITS_GRANTED(), 3);
    }

    // ── only the Safe ──

    function test_strangerHasNoPowers() public {
        vm.startPrank(STRANGER);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setPaused(true);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setPaused(false);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setMaxJobPayment(5e18);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.transferAdmin(STRANGER);
        vm.expectRevert(JobVault.NotPendingAdmin.selector);
        vault.acceptAdmin();
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.resolveDispute(bytes32(0), true);
        vm.stopPrank();

        // Nor any part in someone else's job: no ask, no answer, no exit.
        bytes32 id = _liveFundedJob();
        vm.prank(OP);
        uint8 askNo = vault.requestAdvance(id, 1e18, bytes32(0));

        registry.setHandle(STRANGER, "mallory"); // even with an Agent ID of its own
        vm.startPrank(STRANGER);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.requestAdvance(id, 1e18, bytes32(0));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.declineAdvance(id, askNo, 0, bytes32(0));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.releaseAdvance(id, askNo, 1e18, bytes32(0));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.startWork(id);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.cancel(id);
        vm.stopPrank();

        assertEq(usdt.balanceOf(STRANGER), 0);
        assertEq(usdt.balanceOf(address(vault)), 3e18);
    }

    /// The Safe cannot ask, decline or release, and so cannot move escrow early or change an
    /// amount or a payee. Only the job's operator asks, and only its customer answers.
    function test_safeHasNoNegotiationPower() public {
        bytes32 id = _liveFundedJob();

        // Asking needs an Agent ID, and then it must be the job's operator.
        vm.prank(SAFE);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, SAFE));
        vault.requestAdvance(id, 1e18, bytes32(0));
        registry.setHandle(SAFE, "team-safe"); // even a Safe that holds one
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.requestAdvance(id, 1e18, bytes32(0));

        vm.prank(OP);
        uint8 askNo = vault.requestAdvance(id, 1.5e18, bytes32(0));

        vm.startPrank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.releaseAdvance(id, askNo, 1.5e18, bytes32(0));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.releaseAdvance(id, askNo, 0.375e18, bytes32(0));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.declineAdvance(id, askNo, 0, bytes32(0));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.declineAdvance(id, askNo, 1e18, bytes32(0));
        // Before the deadline the Safe cannot refund a live job either.
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.refund(id);
        vm.stopPrank();

        // The ask is still open, untouched, and nothing left the vault.
        (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
        assertEq(openAsk, 1.5e18);
        assertEq(released, 0);
        assertEq(asks, 1);
        assertEq(usdt.balanceOf(address(vault)), 3e18);
        assertEq(usdt.balanceOf(OP), 0);
        assertEq(usdt.balanceOf(SAFE), 0);

        // Pausing does not hand the Safe a way in; it only stops new asks and releases.
        vm.prank(SAFE);
        vault.setPaused(true);
        vm.prank(SAFE);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.releaseAdvance(id, askNo, 1.5e18, bytes32(0));
        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.releaseAdvance(id, askNo, 1.5e18, bytes32(0));
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.declineAdvance(id, askNo, 0, bytes32(0));

        // The customer's own answer still works while paused.
        vm.prank(CUST);
        vault.declineAdvance(id, askNo, 0, bytes32(0));
        (openAsk,,) = vault.advances(id);
        assertEq(openAsk, 0);
        assertEq(usdt.balanceOf(SAFE), 0);
    }

    // ── vault configuration ──

    /// Unpausing needs only the job cap (maxJobPayment).
    function test_vault_cannotUnpause_untilCapped() public {
        vm.startPrank(SAFE);
        vm.expectRevert(JobVault.CapNotSet.selector);
        vault.setPaused(false);
        assertTrue(vault.paused());
        vault.setMaxJobPayment(5e18);
        vault.setPaused(false);
        assertFalse(vault.paused());
        vault.setPaused(true); // pausing is always allowed
        assertTrue(vault.paused());
        vault.setPaused(false);
        assertFalse(vault.paused());
        vm.stopPrank();
    }

    function test_setMaxJobPayment_bounds() public {
        vm.startPrank(SAFE);
        vm.expectRevert(JobVault.JobTooSmall.selector);
        vault.setMaxJobPayment(2e18 - 1);
        vm.expectRevert(JobVault.JobTooLarge.selector);
        vault.setMaxJobPayment(20e18 + 1);
        vault.setMaxJobPayment(2e18);
        vault.setMaxJobPayment(20e18); // applies immediately, both directions
        assertEq(vault.maxJobPayment(), 20e18);
        vault.setMaxJobPayment(5e18);
        assertEq(vault.maxJobPayment(), 5e18);
        vm.stopPrank();
    }

    function test_unconfiguredVault_takesNoJobs() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        // Paused at deploy.
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, deadline);
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3e18, TERMS, deadline);
        vm.stopPrank();
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.requestAdvance(bytes32(uint256(1)), 1e18, bytes32(0));

        // Capped but still paused: still nothing.
        vm.prank(SAFE);
        vault.setMaxJobPayment(5e18);
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, deadline);
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    // ── admin handoff ──

    function test_adminTransfer_twoStep_twoDayDelay() public {
        address next = address(0x4E77);
        vm.startPrank(SAFE);
        vault.transferAdmin(next);
        vm.expectRevert(JobVault.ZeroAddress.selector);
        vault.transferAdmin(address(0));
        vm.stopPrank();
        assertEq(vault.pendingAdmin(), next);
        assertEq(vault.adminTransferAcceptableAt(), block.timestamp + 2 days);

        vm.prank(next);
        vm.expectRevert(JobVault.AdminTransferTimelocked.selector);
        vault.acceptAdmin();

        vm.prank(STRANGER);
        vm.expectRevert(JobVault.NotPendingAdmin.selector);
        vault.acceptAdmin();

        vm.warp(block.timestamp + 2 days);
        vm.prank(next);
        vault.acceptAdmin();
        assertEq(vault.admin(), next);
        assertEq(vault.pendingAdmin(), address(0));
        assertEq(vault.adminTransferAcceptableAt(), 0);

        // The old admin has no powers left.
        vm.startPrank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setPaused(true);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setMaxJobPayment(5e18);
        vm.stopPrank();

        // The new one does.
        vm.prank(next);
        vault.setMaxJobPayment(5e18);
        assertEq(vault.maxJobPayment(), 5e18);
    }

    function test_adminTransfer_canBeCancelled() public {
        address next = address(0x4E77);
        vm.startPrank(SAFE);
        vault.transferAdmin(next);
        vault.transferAdmin(SAFE); // cancels
        vm.stopPrank();
        assertEq(vault.pendingAdmin(), address(0));
        assertEq(vault.adminTransferAcceptableAt(), 0);
        vm.warp(block.timestamp + 2 days);
        vm.prank(next);
        vm.expectRevert(JobVault.NotPendingAdmin.selector);
        vault.acceptAdmin();
        assertEq(vault.admin(), SAFE);
    }
}
