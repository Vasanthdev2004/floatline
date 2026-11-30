// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// Scratch smoke test of the proposed design. Not part of the repository.

import {Test} from "forge-std/Test.sol";
import {JobVault} from "../src/JobVault.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";

contract ProtoTest is Test {
    MockUSDT usdt;
    MockRegistry registry;
    JobVault vault;
    address constant SAFE = address(0x5AFE);
    address constant OP = address(0x0901);
    address constant CUST = address(0xC001);
    address constant CUST2 = address(0xC002);
    bytes32 constant TERMS = keccak256("terms");
    uint256 salt;

    function setUp() public {
        usdt = new MockUSDT();
        registry = new MockRegistry();
        registry.setHandle(OP, "alice");
        registry.setHandle(CUST, "carol");
        registry.setHandle(CUST2, "dave");
        vault = new JobVault(address(usdt), address(registry), SAFE);
        vm.startPrank(SAFE);
        vault.setMaxJobPayment(5e18);
        vault.setPaused(false);
        vm.stopPrank();
    }

    function _funded(address cust, uint256 pay) internal returns (bytes32 id) {
        vm.prank(OP);
        id = vault.createJob(bytes32(++salt), cust, OP, pay, pay, TERMS, uint64(block.timestamp + 1 days));
        usdt.mint(cust, pay);
        vm.startPrank(cust);
        usdt.approve(address(vault), pay);
        vault.fund(id);
        vm.stopPrank();
    }

    function _deliver(bytes32 id) internal {
        vm.startPrank(OP);
        vault.startWork(id);
        vault.submitDelivery(id, keccak256("d"));
        vm.stopPrank();
    }

    function test_bargain_thenSettle_credits() public {
        bytes32 id = _funded(CUST, 3e18);
        (uint256 cap, uint16 rate) = vault.quoteAdvance(id);
        assertEq(cap, 1.5e18);
        assertEq(rate, 5000);

        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 1.5e18));
        vault.requestAdvance(id, 1.6e18, bytes32(0));

        vm.prank(OP);
        vault.requestAdvance(id, 1.5e18, keccak256("note-ask"));
        vm.prank(CUST);
        vault.counterAdvance(id, 1e18, keccak256("note-counter"));
        // a counter moves nothing and cannot be released
        vm.prank(CUST);
        vm.expectRevert(JobVault.NoOpenAsk.selector);
        vault.releaseAdvance(id, 1e18);

        vm.prank(OP);
        vault.requestAdvance(id, 1e18, bytes32(0)); // takes the counter: ask 2 of 3
        vm.prank(CUST);
        vm.expectRevert(JobVault.AskChanged.selector);
        vault.releaseAdvance(id, 1.5e18);
        vm.prank(CUST);
        vault.releaseAdvance(id, 1e18);

        assertEq(usdt.balanceOf(OP), 1e18);
        assertEq(usdt.balanceOf(address(vault)), 2e18);
        assertEq(vault.totalEscrowed(), 2e18);
        assertEq(vault.idOutstanding(uint256(keccak256("alice"))), 1e18);

        vm.prank(OP);
        vm.expectRevert(JobVault.DuplicateAdvance.selector);
        vault.requestAdvance(id, 0.2e18, bytes32(0));

        _deliver(id);
        vm.prank(CUST);
        vault.acceptDelivery(id);
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.advanceRate(uint256(keccak256("alice"))), 5500);
        assertEq(vault.idLimit(uint256(keccak256("alice"))), 2.3e18);
        assertEq(vault.totalOutstanding(), 0);
    }

    function test_walkAway_customerGetsRemainder_writeOff() public {
        bytes32 id = _funded(CUST, 3e18);
        vm.prank(OP);
        vault.requestAdvance(id, 1e18, bytes32(0));
        vm.prank(CUST);
        vault.releaseAdvance(id, 1e18);
        vm.prank(OP);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 2e18);
        assertEq(usdt.balanceOf(OP), 1e18);
        uint256 alice = uint256(keccak256("alice"));
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.writtenOffPrincipal(alice), 1e18);
        assertEq(vault.advanceRate(alice), 3500);
        assertEq(vault.idHeadroom(alice), 0.8e18);
        assertEq(vault.customerSideWriteOffPrincipal(uint256(keccak256("carol"))), 1e18);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);

        // the next customer's release is capped by what is left of the limit
        bytes32 id2 = _funded(CUST2, 3e18);
        (uint256 cap,) = vault.quoteAdvance(id2);
        assertEq(cap, 0.8e18); // min(35% x 3 = 1.05, headroom 0.80, budget 3)
    }

    function test_askLimit_andExitsWhilePausedAndRegistryDown() public {
        bytes32 id = _funded(CUST, 3e18);
        for (uint256 i; i < 3; i++) {
            vm.prank(OP);
            vault.requestAdvance(id, 1e18, bytes32(0));
        }
        vm.prank(OP);
        vm.expectRevert(JobVault.AskLimit.selector);
        vault.requestAdvance(id, 1e18, bytes32(0));

        vm.prank(SAFE);
        vault.setPaused(true);
        registry.setBroken(true);
        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.releaseAdvance(id, 1e18);
        vm.prank(CUST);
        vault.rejectAdvance(id, bytes32(0)); // no money, no registry: works paused
        vm.prank(OP);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
    }
}
