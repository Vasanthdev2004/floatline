// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {JobVault} from "../src/JobVault.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";

contract MockSafe {
    function exec(address to, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = to.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }
}

/// Runs the real deploy logic, then the Safe's two transactions from the mainnet runbook in
/// order, then a smoke job with an early release, so the runbook itself is tested rather than
/// just described.
contract DeployScriptTest is Test {
    Deploy script;
    MockUSDT usdt;
    MockRegistry registry;
    MockSafe safe;

    address constant OP = address(0x0901);
    address constant CUST = address(0xC001);
    bytes32 constant TERMS = keccak256("t");

    function setUp() public {
        script = new Deploy();
        usdt = new MockUSDT();
        registry = new MockRegistry();
        safe = new MockSafe();
        registry.setHandle(OP, "me");
        registry.setHandle(CUST, "cofounder");
    }

    function _deploy() internal returns (JobVault) {
        return script.deploy(Deploy.Config({asset: address(usdt), registry: address(registry), safe: address(safe)}));
    }

    function test_deploy_handsEverythingToTheSafe_paused() public {
        JobVault vault = _deploy();
        assertEq(vault.admin(), address(safe));
        assertEq(vault.pendingAdmin(), address(0));
        assertTrue(vault.paused());
        assertEq(vault.maxJobPayment(), 0);
        assertEq(address(vault.asset()), address(usdt));
        assertEq(address(vault.registry()), address(registry));
        assertEq(vault.totalEscrowed(), 0);

        // The deployer (the script's broadcaster), the script and this test have no powers.
        address[3] memory others = [DEFAULT_SENDER, address(script), address(this)];
        for (uint256 i; i < others.length; ++i) {
            vm.startPrank(others[i]);
            vm.expectRevert(JobVault.NotAuthorized.selector);
            vault.setMaxJobPayment(5e18);
            vm.expectRevert(JobVault.NotAuthorized.selector);
            vault.setPaused(false);
            vm.expectRevert(JobVault.NotAuthorized.selector);
            vault.transferAdmin(others[i]);
            vm.stopPrank();
        }

        // Nothing can be escrowed before the Safe's two transactions.
        vm.prank(OP);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.prank(CUST);
        vm.expectRevert(JobVault.EnforcedPause.selector);
        vault.postJob(bytes32(uint256(1)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
    }

    function test_deploy_requiresADeployedSafe() public {
        vm.expectRevert(bytes("Deploy: FLOATLINE_SAFE must be set"));
        script.deploy(Deploy.Config({asset: address(usdt), registry: address(registry), safe: address(0)}));
        vm.expectRevert(bytes("Deploy: FLOATLINE_SAFE has no code (is the Safe deployed on this chain?)"));
        script.deploy(Deploy.Config({asset: address(usdt), registry: address(registry), safe: address(0x1234)}));
    }

    function test_runbook_endToEnd_thenSmokeJob() public {
        JobVault vault = _deploy();

        // Out of order, the unpause is refused: the job cap has to be set before it.
        vm.expectRevert(JobVault.CapNotSet.selector);
        safe.exec(address(vault), abi.encodeCall(JobVault.setPaused, (false)));

        // The two Safe transactions, exactly as the Safe will send them.
        safe.exec(address(vault), abi.encodeCall(JobVault.setMaxJobPayment, (5e18)));
        safe.exec(address(vault), abi.encodeCall(JobVault.setPaused, (false)));
        assertEq(vault.maxJobPayment(), 5e18);
        assertFalse(vault.paused());

        // Smoke job between two holders, each step a transaction of its own: post 3.00, claim,
        // ask 1.50, decline with a suggestion of 1.00, ask 1.00, release 1.00, start, deliver,
        // accept.
        uint256 opId = vault.agentIdOf(OP);
        uint256 custId = vault.agentIdOf(CUST);
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        bytes32 id = vault.postJob(bytes32(uint256(1)), 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        vm.stopPrank();
        assertEq(usdt.allowance(CUST, address(vault)), 0); // exact approval, fully used
        assertEq(usdt.balanceOf(address(vault)), 3e18);

        vm.prank(OP);
        vault.claimJob(id, TERMS);
        assertEq(vault.activeClaims(opId), 1);

        vm.prank(OP);
        assertEq(vault.requestAdvance(id, 1.5e18, bytes32(0)), 1);
        vm.prank(CUST);
        vault.declineAdvance(id, 1, 1e18, bytes32(0));
        vm.prank(OP);
        assertEq(vault.requestAdvance(id, 1e18, bytes32(0)), 2);

        uint256 n = usdt.transferCount();
        vm.prank(CUST);
        vault.releaseAdvance(id, 2, 1e18, bytes32(0));
        assertEq(usdt.transferCount(), n + 1);
        (address f0, address t0, uint256 a0) = usdt.transferLog(n);
        assertEq(f0, address(vault));
        assertEq(t0, OP);
        assertEq(a0, 1e18);

        vm.startPrank(OP);
        vault.startWork(id);
        vault.submitDelivery(id, keccak256("d"));
        vm.stopPrank();

        n = usdt.transferCount();
        vm.prank(CUST);
        vault.acceptDelivery(id);
        assertEq(usdt.transferCount(), n + 1);
        (address f1, address t1, uint256 a1) = usdt.transferLog(n);
        assertEq(f1, address(vault));
        assertEq(t1, OP);
        assertEq(a1, 2e18);

        // The operator has the whole price, nothing is left in the vault, the Safe received
        // nothing, and the operator's credit rose.
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(CUST), 0);
        assertEq(usdt.balanceOf(address(safe)), 0);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.activeClaims(opId), 0);
        assertEq(vault.acceptedJobs(opId), 1);
        assertEq(vault.creditsGranted(custId), 1);
        assertEq(vault.advanceRate(opId), 5500);
        assertEq(vault.idLimit(opId), 2.3e18);
    }
}
