// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";

contract SixDecimalToken {
    uint8 public constant decimals = 6;
}

/// Starts from a bare deployment (nothing wired, capped or unpaused) to test the fail-closed
/// defaults and every admin power in PERMISSIONS.
contract AdminTest is Test {
    MockUSDT usdt;
    MockRegistry registry;
    JobVault vault;
    FloatPool pool;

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
        pool = new FloatPool(address(usdt), address(registry), SAFE);
    }

    // ── constructors ──

    function test_deploysPaused_uncapped_withSafeAsAdmin() public view {
        assertEq(vault.admin(), SAFE);
        assertEq(pool.admin(), SAFE);
        assertTrue(vault.paused());
        assertTrue(pool.paused());
        assertEq(vault.maxJobPayment(), 0);
        assertEq(pool.maxTotalExposure(), 0);
        assertEq(pool.maxAdvance(), 0);
        assertTrue(pool.allowedDepositor(SAFE));
        assertFalse(pool.allowedDepositor(address(this))); // the deployer gets nothing
        assertEq(address(vault.asset()), address(usdt));
        assertEq(address(pool.asset()), address(usdt));
        assertEq(address(vault.registry()), address(registry));
        assertEq(address(pool.registry()), address(registry));
    }

    function test_constructor_rejectsNon18DecimalToken() public {
        address six = address(new SixDecimalToken());
        vm.expectRevert(JobVault.InvalidAssetDecimals.selector);
        new JobVault(six, address(registry), SAFE);
        vm.expectRevert(FloatPool.InvalidAssetDecimals.selector);
        new FloatPool(six, address(registry), SAFE);
    }

    function test_constructor_rejectsZeroAdmin_andCodelessRegistry() public {
        vm.expectRevert(JobVault.ZeroAddress.selector);
        new JobVault(address(usdt), address(registry), address(0));
        vm.expectRevert(FloatPool.ZeroAddress.selector);
        new FloatPool(address(usdt), address(registry), address(0));
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        new JobVault(address(usdt), address(0xdead), SAFE);
        vm.expectRevert(AgentIdGate.RegistryUnavailable.selector);
        new FloatPool(address(usdt), address(0xdead), SAFE);
    }

    function test_immutableLimits() public view {
        assertEq(vault.MIN_JOB_PAYMENT(), 2e18);
        assertEq(vault.MAX_JOB_PAYMENT(), 20e18);
        assertEq(vault.REVIEW_PERIOD(), 3 days);
        assertEq(pool.HARD_MAX_TOTAL_EXPOSURE(), 100e18);
        assertEq(pool.HARD_MAX_ADVANCE(), 10e18);
        assertEq(pool.STARTER_LIMIT(), 1.8e18);
        assertEq(pool.MIN_ADVANCE(), 0.1e18);
        assertEq(pool.MIN_CREDIT_PRINCIPAL(), 1e18);
        assertEq(pool.FEE_BPS(), 200);
        assertEq(pool.RESERVE_CUT_BPS(), 2000);
    }

    // ── only the Safe ──

    function test_strangerHasNoPowers() public {
        vm.startPrank(STRANGER);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setPaused(true);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setMaxJobPayment(5e18);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.wireFloatPool(address(pool));
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.transferAdmin(STRANGER);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.resolveDispute(bytes32(0), true);

        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.setPaused(false);
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.setCaps(100e18, 2e18);
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.executeCapsRaise();
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.cancelCapsRaise();
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.wireJobVault(address(vault));
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.setDepositorAllowed(STRANGER, true);
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.grantAdvanceEligibleCustomer(CUST);
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.revokeAdvanceEligibleCustomer(1);
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.transferAdmin(STRANGER);

        // Only the wired vault can repay or write off.
        vm.expectRevert(FloatPool.NotWired.selector);
        pool.repayAdvance(bytes32(0), 0, true);
        vm.stopPrank();

        vm.prank(SAFE);
        pool.wireJobVault(address(vault));
        vm.startPrank(STRANGER);
        vm.expectRevert(FloatPool.NotJobVault.selector);
        pool.repayAdvance(bytes32(0), 0, true);
        vm.expectRevert(FloatPool.NotJobVault.selector);
        pool.writeOff(bytes32(0));
        vm.stopPrank();
    }

    // ── vault configuration ──

    function test_vault_cannotUnpause_untilWiredAndCapped() public {
        vm.startPrank(SAFE);
        vm.expectRevert(JobVault.NotWired.selector);
        vault.setPaused(false);
        vault.wireFloatPool(address(pool));
        vm.expectRevert(JobVault.CapNotSet.selector);
        vault.setPaused(false);
        vault.setMaxJobPayment(5e18);
        vault.setPaused(false);
        assertFalse(vault.paused());
        vault.setPaused(true); // pausing is always allowed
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
        vm.stopPrank();
    }

    function test_wiring_isSetOnce_andChecksTokenAndRegistry() public {
        MockUSDT otherToken = new MockUSDT();
        MockRegistry otherRegistry = new MockRegistry();
        FloatPool poolOtherToken = new FloatPool(address(otherToken), address(registry), SAFE);
        FloatPool poolOtherRegistry = new FloatPool(address(usdt), address(otherRegistry), SAFE);
        JobVault vaultOtherToken = new JobVault(address(otherToken), address(registry), SAFE);

        vm.startPrank(SAFE);
        vm.expectRevert(JobVault.ConfigurationMismatch.selector);
        vault.wireFloatPool(address(poolOtherToken));
        vm.expectRevert(JobVault.ConfigurationMismatch.selector);
        vault.wireFloatPool(address(poolOtherRegistry));
        vm.expectRevert(JobVault.ZeroAddress.selector);
        vault.wireFloatPool(address(0));
        vm.expectRevert(FloatPool.ConfigurationMismatch.selector);
        pool.wireJobVault(address(vaultOtherToken));
        vm.expectRevert(FloatPool.ConfigurationMismatch.selector);
        pool.wireJobVault(address(usdt)); // not a vault at all

        vault.wireFloatPool(address(pool));
        pool.wireJobVault(address(vault));
        vm.expectRevert(JobVault.AlreadyWired.selector);
        vault.wireFloatPool(address(pool));
        vm.expectRevert(FloatPool.AlreadyWired.selector);
        pool.wireJobVault(address(vault));
        vm.stopPrank();
    }

    function test_unconfiguredVault_takesNoJobs() public {
        vm.startPrank(SAFE);
        vault.wireFloatPool(address(pool));
        vm.stopPrank();
        // Paused at deploy.
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
    }

    // ── pool caps ──

    function test_setCaps_firstIsImmediate_raiseWaitsTwoDays_lowerIsImmediate() public {
        vm.startPrank(SAFE);
        pool.setCaps(50e18, 2e18);
        assertEq(pool.maxTotalExposure(), 50e18);
        assertEq(pool.maxAdvance(), 2e18);

        // raise: queued
        pool.setCaps(100e18, 2e18);
        assertEq(pool.maxTotalExposure(), 50e18);
        assertEq(pool.capRaiseExecutableAt(), block.timestamp + 2 days);
        vm.expectRevert(FloatPool.CapRaiseTimelocked.selector);
        pool.executeCapsRaise();
        vm.warp(block.timestamp + 2 days);
        pool.executeCapsRaise();
        assertEq(pool.maxTotalExposure(), 100e18);
        assertEq(pool.capRaiseExecutableAt(), 0);

        // lower: immediate, and it cancels a queued raise
        pool.setCaps(100e18, 5e18);
        assertEq(pool.maxAdvance(), 2e18);
        pool.setCaps(40e18, 1e18);
        assertEq(pool.maxTotalExposure(), 40e18);
        assertEq(pool.maxAdvance(), 1e18);
        assertEq(pool.capRaiseExecutableAt(), 0);
        vm.expectRevert(FloatPool.NoCapRaiseQueued.selector);
        pool.executeCapsRaise();

        // raise one, lower the other: refused
        vm.expectRevert(FloatPool.MixedCapChange.selector);
        pool.setCaps(50e18, 0.5e18);

        // cancel
        pool.setCaps(50e18, 1e18);
        pool.cancelCapsRaise();
        vm.expectRevert(FloatPool.NoCapRaiseQueued.selector);
        pool.cancelCapsRaise();
        vm.stopPrank();
    }

    function test_setCaps_cannotExceedBytecodeCeilings_orBeZero() public {
        vm.startPrank(SAFE);
        vm.expectRevert(FloatPool.AboveHardCap.selector);
        pool.setCaps(100e18 + 1, 2e18);
        vm.expectRevert(FloatPool.AboveHardCap.selector);
        pool.setCaps(100e18, 10e18 + 1);
        vm.expectRevert(FloatPool.ZeroAmount.selector);
        pool.setCaps(0, 2e18);
        vm.expectRevert(FloatPool.ZeroAmount.selector);
        pool.setCaps(100e18, 0);
        pool.setCaps(100e18, 10e18);
        vm.stopPrank();
    }

    // ── deposits: team only ──

    function test_deposit_callerAndReceiverMustBothBeAllowed() public {
        usdt.mint(SAFE, 10e18);
        usdt.mint(STRANGER, 10e18);
        vm.prank(SAFE);
        usdt.approve(address(pool), type(uint256).max);
        vm.prank(STRANGER);
        usdt.approve(address(pool), type(uint256).max);

        vm.startPrank(SAFE);
        vm.expectRevert(FloatPool.EnforcedPause.selector); // paused at deploy
        pool.deposit(1e18, SAFE);
        pool.setPaused(false);
        vm.expectRevert(FloatPool.DepositorNotAllowed.selector);
        pool.deposit(1e18, STRANGER); // allowed caller, outside receiver
        pool.deposit(5e18, SAFE);
        vm.stopPrank();

        vm.prank(STRANGER);
        vm.expectRevert(FloatPool.DepositorNotAllowed.selector);
        pool.deposit(1e18, SAFE); // outside caller, allowed receiver

        vm.prank(SAFE);
        pool.setDepositorAllowed(STRANGER, true);
        vm.prank(STRANGER);
        pool.deposit(1e18, STRANGER);
        assertEq(pool.totalAssets(), 6e18);

        // Removing a depositor never touches shares it already holds.
        vm.prank(SAFE);
        pool.setDepositorAllowed(STRANGER, false);
        vm.prank(STRANGER);
        pool.withdraw(1e18, STRANGER, STRANGER);
        assertEq(usdt.balanceOf(STRANGER), 10e18);
    }

    // ── advance-eligible customers ──

    function test_grantCustomer_derivesIdFromRegistry_rejectsNonHolder() public {
        vm.startPrank(SAFE);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, STRANGER));
        pool.grantAdvanceEligibleCustomer(STRANGER);

        pool.grantAdvanceEligibleCustomer(CUST);
        uint256 carol = uint256(keccak256(bytes("carol")));
        assertTrue(pool.advanceEligibleCustomer(carol));
        pool.revokeAdvanceEligibleCustomer(carol);
        assertFalse(pool.advanceEligibleCustomer(carol));
        vm.stopPrank();
    }

    // ── admin handoff ──

    function test_adminTransfer_twoStep_twoDayDelay_onBothContracts() public {
        address next = address(0x4E77);
        vm.startPrank(SAFE);
        vault.transferAdmin(next);
        pool.transferAdmin(next);
        vm.expectRevert(JobVault.ZeroAddress.selector);
        vault.transferAdmin(address(0));
        vm.stopPrank();

        vm.startPrank(next);
        vm.expectRevert(JobVault.AdminTransferTimelocked.selector);
        vault.acceptAdmin();
        vm.expectRevert(FloatPool.AdminTransferTimelocked.selector);
        pool.acceptAdmin();
        vm.stopPrank();

        vm.prank(STRANGER);
        vm.expectRevert(JobVault.NotPendingAdmin.selector);
        vault.acceptAdmin();

        vm.warp(block.timestamp + 2 days);
        vm.startPrank(next);
        vault.acceptAdmin();
        pool.acceptAdmin();
        vm.stopPrank();
        assertEq(vault.admin(), next);
        assertEq(pool.admin(), next);

        // The old admin has no powers left.
        vm.prank(SAFE);
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setPaused(true);
    }

    function test_adminTransfer_canBeCancelled() public {
        address next = address(0x4E77);
        vm.startPrank(SAFE);
        vault.transferAdmin(next);
        vault.transferAdmin(SAFE); // cancels
        vm.stopPrank();
        assertEq(vault.pendingAdmin(), address(0));
        vm.warp(block.timestamp + 2 days);
        vm.prank(next);
        vm.expectRevert(JobVault.NotPendingAdmin.selector);
        vault.acceptAdmin();
    }
}
