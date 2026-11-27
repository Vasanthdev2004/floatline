// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";
import {FloatPoolHarness} from "./mocks/FloatPoolHarness.sol";

/// @dev Shared fixture: a configured, seeded, unpaused deployment matching the launch runbook
///      (caps 100 / 2, job cap 5, pool seed 100), with Agent ID holders on both sides.
abstract contract Base is Test {
    MockUSDT usdt;
    MockRegistry registry;
    JobVault vault;
    FloatPoolHarness pool;

    address constant SAFE = address(0x5AFE);
    address constant OP = address(0x0901);       // "alice"
    address constant OP2 = address(0x0902);      // "bob"
    address constant CUST = address(0xC001);     // "carol", eligible
    address constant CUST2 = address(0xC002);    // "dave", eligible
    address constant CUST3 = address(0xC003);    // "erin", eligible
    address constant CUST_X = address(0xC0FF);   // "frank", holder but NOT eligible
    address constant NOBODY = address(0xBAD);    // no Agent ID

    uint256 constant MAX_EXPOSURE = 100e18;
    uint256 constant MAX_ADVANCE = 2e18;
    uint256 constant MAX_JOB = 5e18;
    uint256 constant SEED = 100e18;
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

        vault = new JobVault(address(usdt), address(registry), SAFE);
        pool = new FloatPoolHarness(address(usdt), address(registry), SAFE);

        vm.startPrank(SAFE);
        vault.wireFloatPool(address(pool));
        pool.wireJobVault(address(vault));
        pool.setCaps(MAX_EXPOSURE, _maxAdvance());
        vault.setMaxJobPayment(_maxJob());
        pool.grantAdvanceEligibleCustomer(CUST);
        pool.grantAdvanceEligibleCustomer(CUST2);
        pool.grantAdvanceEligibleCustomer(CUST3);
        vm.stopPrank();

        // The pool's pause blocks deposits, so it is unpaused before seeding. Nothing can be
        // borrowed in between: the vault is still paused, so no job can be funded.
        vm.prank(SAFE);
        pool.setPaused(false);
        _seed(SEED);
        vm.prank(SAFE);
        vault.setPaused(false);
    }

    /// Launch caps by default; a suite can widen them to the bytecode ceilings.
    function _maxAdvance() internal pure virtual returns (uint256) { return MAX_ADVANCE; }
    function _maxJob() internal pure virtual returns (uint256) { return MAX_JOB; }

    function _seed(uint256 amount) internal {
        usdt.mint(SAFE, amount);
        vm.startPrank(SAFE);
        usdt.approve(address(pool), amount);
        pool.deposit(amount, SAFE);
        vm.stopPrank();
    }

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

    function _draw(bytes32 id) internal returns (uint256 p) {
        (, address op,) = _partiesPay(id);
        vm.prank(op);
        p = pool.requestAdvance(id);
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

    /// Full happy path with an advance; returns the principal drawn.
    function _cycle(address op, address cust, uint256 pay) internal returns (uint256 p) {
        bytes32 id = _funded(op, cust, pay);
        p = _draw(id);
        _deliver(id);
        _accept(id);
    }

    /// Job with an advance that the operator refunds, writing the advance off.
    function _loss(address op, address cust, uint256 pay) internal returns (uint256 p) {
        bytes32 id = _funded(op, cust, pay);
        p = _draw(id);
        vm.prank(op);
        vault.refund(id);
    }
}
