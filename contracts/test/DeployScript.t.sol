// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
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

/// Runs the real deploy logic, then the Safe's steps from the mainnet runbook in order, then a
/// smoke job, so the runbook itself is tested rather than just described.
contract DeployScriptTest is Test {
    Deploy script;
    MockUSDT usdt;
    MockRegistry registry;
    MockSafe safe;

    address constant OP = address(0x0901);
    address constant CUST = address(0xC001);

    function setUp() public {
        script = new Deploy();
        usdt = new MockUSDT();
        registry = new MockRegistry();
        safe = new MockSafe();
        registry.setHandle(OP, "me");
        registry.setHandle(CUST, "cofounder");
    }

    function _deploy() internal returns (JobVault vault, FloatPool pool) {
        return script.deploy(Deploy.Config({asset: address(usdt), registry: address(registry), safe: address(safe)}));
    }

    function test_deploy_handsEverythingToTheSafe_paused() public {
        (JobVault vault, FloatPool pool) = _deploy();
        assertEq(vault.admin(), address(safe));
        assertEq(pool.admin(), address(safe));
        assertTrue(vault.paused());
        assertTrue(pool.paused());
        assertEq(address(vault.floatPool()), address(0));
        assertEq(address(pool.jobVault()), address(0));
        assertEq(vault.maxJobPayment(), 0);
        assertEq(pool.maxTotalExposure(), 0);
        assertTrue(pool.allowedDepositor(address(safe)));

        // The deployer (the script's broadcaster) has no powers.
        vm.expectRevert(JobVault.NotAuthorized.selector);
        vault.setMaxJobPayment(5e18);
        vm.expectRevert(FloatPool.NotAuthorized.selector);
        pool.setCaps(100e18, 2e18);
    }

    function test_deploy_requiresADeployedSafe() public {
        vm.expectRevert(bytes("Deploy: FLOATLINE_SAFE must be set"));
        script.deploy(Deploy.Config({asset: address(usdt), registry: address(registry), safe: address(0)}));
        vm.expectRevert(bytes("Deploy: FLOATLINE_SAFE has no code (is the Safe deployed on this chain?)"));
        script.deploy(Deploy.Config({asset: address(usdt), registry: address(registry), safe: address(0x1234)}));
    }

    function test_runbook_endToEnd_thenSmokeJob() public {
        (JobVault vault, FloatPool pool) = _deploy();
        uint256 seed = 60e18;
        usdt.mint(address(safe), seed);

        // Steps 1-6, exactly as the Safe will send them.
        safe.exec(address(vault), abi.encodeCall(JobVault.wireFloatPool, (address(pool))));
        safe.exec(address(pool), abi.encodeCall(FloatPool.wireJobVault, (address(vault))));
        safe.exec(address(pool), abi.encodeCall(FloatPool.setCaps, (100e18, 2e18)));
        safe.exec(address(vault), abi.encodeCall(JobVault.setMaxJobPayment, (5e18)));
        safe.exec(address(pool), abi.encodeCall(FloatPool.grantAdvanceEligibleCustomer, (CUST)));
        safe.exec(address(pool), abi.encodeCall(FloatPool.setPaused, (false)));
        safe.exec(address(usdt), abi.encodeWithSignature("approve(address,uint256)", address(pool), seed));
        safe.exec(address(pool), abi.encodeCall(FloatPool.deposit, (seed, address(safe))));
        safe.exec(address(vault), abi.encodeCall(JobVault.setPaused, (false)));

        assertEq(pool.totalAssets(), seed);
        assertEq(usdt.allowance(address(safe), address(pool)), 0); // exact approval, fully used

        // Smoke job: 3 USDT, pool paid before operator.
        vm.prank(OP);
        bytes32 id = vault.createJob(bytes32(uint256(1)), CUST, OP, 3e18, 3e18, keccak256("t"), uint64(block.timestamp + 1 days));
        usdt.mint(CUST, 3e18);
        vm.startPrank(CUST);
        usdt.approve(address(vault), 3e18);
        vault.fund(id);
        vm.stopPrank();
        vm.startPrank(OP);
        assertEq(pool.requestAdvance(id), 1.5e18);
        vault.startWork(id);
        vault.submitDelivery(id, keccak256("d"));
        vm.stopPrank();

        uint256 n = usdt.transferCount();
        vm.prank(CUST);
        vault.acceptDelivery(id);
        (, address t0, uint256 a0) = usdt.transferLog(n);
        (, address t1, uint256 a1) = usdt.transferLog(n + 1);
        assertEq(t0, address(pool));
        assertEq(a0, 1.53e18);
        assertEq(t1, OP);
        assertEq(a1, 1.47e18);
    }
}
