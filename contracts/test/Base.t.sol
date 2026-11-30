// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {JobVault} from "../src/JobVault.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";
import {JobVaultHarness} from "./mocks/JobVaultHarness.sol";

/// @dev Shared fixture: a capped, unpaused JobVault matching the launch runbook (job cap 5),
///      with Agent ID holders on both sides. The vault is the test harness, so a suite can
///      seed an Agent ID's credit history with setHistory.
abstract contract Base is Test {
    MockUSDT usdt;
    MockRegistry registry;
    JobVaultHarness vault;

    address constant SAFE = address(0x5AFE);
    address constant OP = address(0x0901);       // "alice"
    address constant OP2 = address(0x0902);      // "bob"
    address constant CUST = address(0xC001);     // "carol"
    address constant CUST2 = address(0xC002);    // "dave"
    address constant CUST3 = address(0xC003);    // "erin"
    address constant CUST_X = address(0xC0FF);   // "frank"
    address constant NOBODY = address(0xBAD);    // no Agent ID

    uint256 constant MAX_JOB = 5e18;
    bytes32 constant TERMS = keccak256("terms");

    uint256 salt;

    function setUp() public virtual {
        usdt = new MockUSDT();
        registry = new MockRegistry();
        registry.setHandle(OP, "alice");
        registry.setHandle(OP2, "bob");
        registry.setHandle(CUST, "carol");
        registry.setHandle(CUST2, "dave");
        registry.setHandle(CUST3, "erin");
        registry.setHandle(CUST_X, "frank");

        vault = new JobVaultHarness(address(usdt), address(registry), SAFE);

        // The two Safe transactions of the launch runbook.
        vm.startPrank(SAFE);
        vault.setMaxJobPayment(_maxJob());
        vault.setPaused(false);
        vm.stopPrank();
    }

    /// Launch job cap by default; a suite can widen it to the bytecode ceiling.
    function _maxJob() internal pure virtual returns (uint256) { return MAX_JOB; }

    function _id(string memory handle) internal pure returns (uint256) {
        return uint256(keccak256(bytes(handle)));
    }

    function _create(address op, address cust, uint256 pay, uint256 budget) internal returns (bytes32 id) {
        vm.prank(op);
        id = vault.createJob(bytes32(++salt), cust, op, pay, budget, TERMS, uint64(block.timestamp + 1 days));
    }

    function _fund(bytes32 id) internal {
        (address cust,, uint256 pay) = _partiesPay(id);
        usdt.mint(cust, pay);
        vm.startPrank(cust);
        usdt.approve(address(vault), pay);
        vault.fund(id);
        vm.stopPrank();
    }

    function _partiesPay(bytes32 id) internal view returns (address cust, address op, uint256 pay) {
        (cust, op,,) = vault.jobParties(id);
        (, pay,) = vault.jobEconomics(id);
    }

    function _funded(address op, address cust, uint256 pay) internal returns (bytes32 id) {
        id = _create(op, cust, pay, pay);
        _fund(id);
    }

    /// The operator asks for the whole current cap and the customer releases all of it.
    /// Returns the amount released.
    function _draw(bytes32 id) internal returns (uint256 p) {
        (address cust, address op,) = _partiesPay(id);
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        p = q.cap;
        vm.prank(op);
        uint8 askNo = vault.requestAdvance(id, p, bytes32(0));
        vm.prank(cust);
        vault.releaseAdvance(id, askNo, p, bytes32(0));
    }

    function _deliver(bytes32 id) internal {
        (, address op,) = _partiesPay(id);
        vm.startPrank(op);
        vault.startWork(id);
        vault.submitDelivery(id, keccak256(abi.encode("delivery", id)));
        vm.stopPrank();
    }

    function _accept(bytes32 id) internal {
        (address cust,,) = _partiesPay(id);
        vm.prank(cust);
        vault.acceptDelivery(id);
    }

    /// Full happy path with an early release; returns the amount released.
    function _cycle(address op, address cust, uint256 pay) internal returns (uint256 p) {
        bytes32 id = _funded(op, cust, pay);
        p = _draw(id);
        _deliver(id);
        _accept(id);
    }

    /// Job with an early release that the operator refunds, writing the release off.
    function _loss(address op, address cust, uint256 pay) internal returns (uint256 p) {
        bytes32 id = _funded(op, cust, pay);
        p = _draw(id);
        vm.prank(op);
        vault.refund(id);
    }
}
