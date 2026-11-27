// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {IAgentIdRegistry, IERC20Decimals} from "../src/interfaces.sol";

/// BSC mainnet fork: the real Agent ID registry and the real USDT, one full job and one
/// refunded job.
///
/// Skipped unless BSC_RPC_URL is set. The default block and holders are two public Agent ID
/// holders as of that block; override them with your own wallets:
///
///   export BSC_RPC_URL=...                 # an archive RPC if you keep the pinned block
///   export BSC_FORK_BLOCK=136034546        # optional
///   export FORK_OPERATOR=0x...             # optional: an Agent ID holder
///   export FORK_CUSTOMER=0x...             # optional: a different Agent ID holder
///   forge test --match-contract BscForkTest -vv
contract BscForkTest is Test {
    address constant REGISTRY = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    uint256 constant PINNED_BLOCK = 136034546;

    address constant SAFE = address(0x5AFE5AFE);
    address constant NON_HOLDER = address(0xBAD0BAD0BAD0);

    JobVault vault;
    FloatPool pool;
    address op;
    address cust;
    bool forked;

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc, vm.envOr("BSC_FORK_BLOCK", PINNED_BLOCK));
        forked = true;

        op = vm.envOr("FORK_OPERATOR", address(0x8e3E2602C762629C5cBFf43eE1F44f9Dca5bdB89));
        cust = vm.envOr("FORK_CUSTOMER", address(0xc4dAc9e9B2F0243C5314e6a9a5739EeDDB29Bac0));

        vault = new JobVault(USDT, REGISTRY, SAFE);
        pool = new FloatPool(USDT, REGISTRY, SAFE);

        deal(USDT, SAFE, 60e18);
        vm.startPrank(SAFE);
        vault.wireFloatPool(address(pool));
        pool.wireJobVault(address(vault));
        pool.setCaps(100e18, 2e18);
        vault.setMaxJobPayment(5e18);
        pool.grantAdvanceEligibleCustomer(cust);
        pool.setPaused(false);
        IERC20(USDT).approve(address(pool), 60e18);
        pool.deposit(60e18, SAFE);
        vault.setPaused(false);
        vm.stopPrank();
    }

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function test_fork_realRegistryAndToken() public onlyFork {
        assertEq(block.chainid, 56);
        assertEq(IERC20Decimals(USDT).decimals(), 18);

        IAgentIdRegistry r = IAgentIdRegistry(REGISTRY);
        assertEq(r.balanceOf(op), 1);
        string memory handle = r.handleOf(op);
        assertGt(bytes(handle).length, 0);

        // The Agent ID is keccak256 of the raw handle, which is also the registry's token ID.
        uint256 id = uint256(keccak256(bytes(handle)));
        assertEq(vault.agentIdOf(op), id);
        (bool ok, bytes memory ret) = REGISTRY.staticcall(abi.encodeWithSignature("ownerOf(uint256)", id));
        assertTrue(ok);
        assertEq(abi.decode(ret, (address)), op);

        // A non-holder: balance 0, empty handle, no revert.
        assertEq(r.balanceOf(NON_HOLDER), 0);
        assertEq(bytes(r.handleOf(NON_HOLDER)).length, 0);
        assertEq(vault.agentIdOf(NON_HOLDER), 0);
        assertTrue(vault.agentIdOf(op) != vault.agentIdOf(cust));
    }

    function test_fork_nonHolder_cannotCreateJob() public onlyFork {
        vm.prank(NON_HOLDER);
        vm.expectRevert(abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NON_HOLDER));
        vault.createJob(bytes32(uint256(1)), cust, NON_HOLDER, 3e18, 3e18, keccak256("t"), uint64(block.timestamp + 1 days));
    }

    function _fundedJob(uint256 salt) internal returns (bytes32 id) {
        vm.prank(op);
        id = vault.createJob(bytes32(salt), cust, op, 3e18, 3e18, keccak256("t"), uint64(block.timestamp + 1 days));
        deal(USDT, cust, 3e18);
        vm.startPrank(cust);
        IERC20(USDT).approve(address(vault), 3e18);
        vault.fund(id);
        vm.stopPrank();
    }

    function test_fork_fullJob_poolPaidFirst_creditRises() public onlyFork {
        IERC20 t = IERC20(USDT);
        uint256 opId = vault.agentIdOf(op);
        uint256 opBefore = t.balanceOf(op);
        uint256 poolBefore = t.balanceOf(address(pool));

        bytes32 id = _fundedJob(1);
        vm.startPrank(op);
        assertEq(pool.requestAdvance(id), 1.5e18);
        vault.startWork(id);
        vault.recordExpense(id, 0.25e18, keccak256("receipt"));
        vault.submitDelivery(id, keccak256("deliverable"));
        vm.stopPrank();

        vm.recordLogs();
        vm.prank(cust);
        vault.acceptDelivery(id);

        // The real token's Transfer logs, in order: vault -> pool 1.53, then vault -> operator 1.47.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 transferTopic = keccak256("Transfer(address,address,uint256)");
        address[2] memory tos;
        uint256[2] memory amounts;
        uint256 n;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == USDT && logs[i].topics[0] == transferTopic) {
                assertLt(n, 2, "more than two USDT transfers in settlement");
                assertEq(address(uint160(uint256(logs[i].topics[1]))), address(vault));
                tos[n] = address(uint160(uint256(logs[i].topics[2])));
                amounts[n] = abi.decode(logs[i].data, (uint256));
                n++;
            }
        }
        assertEq(n, 2);
        assertEq(tos[0], address(pool));
        assertEq(amounts[0], 1.53e18);
        assertEq(tos[1], op);
        assertEq(amounts[1], 1.47e18);

        assertEq(t.balanceOf(op) - opBefore, 2.97e18);
        assertEq(t.balanceOf(address(pool)) - poolBefore, 0.03e18);
        assertEq(t.balanceOf(address(vault)), 0);
        assertEq(pool.advanceRate(opId), 5500);
        assertEq(pool.idLimit(opId), 2.3e18);
    }

    function test_fork_refundedJob_customerWhole_writeOffOnAgentId() public onlyFork {
        IERC20 t = IERC20(USDT);
        uint256 opId = vault.agentIdOf(op);
        uint256 custId = vault.agentIdOf(cust);

        bytes32 id = _fundedJob(2);
        vm.prank(op);
        pool.requestAdvance(id);
        vm.prank(op);
        vault.refund(id);

        assertEq(t.balanceOf(cust), 3e18);
        assertEq(t.balanceOf(address(vault)), 0);
        assertEq(pool.writtenOffJobs(opId), 1);
        assertEq(pool.writtenOffPrincipal(opId), 1.5e18);
        assertEq(pool.customerSideWriteOffJobs(custId), 1);
        assertEq(pool.advanceRate(opId), 3500);
        assertEq(pool.idHeadroom(opId), 0.3e18);
        assertEq(pool.totalAssets(), 60e18 - 1.5e18);
    }
}
