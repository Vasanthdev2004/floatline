// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {IAgentIdRegistry, IERC20Decimals} from "../src/interfaces.sol";

/// BSC mainnet fork: the real Agent ID registry and the real USDT, one full job with an early
/// release, and one job refunded after a release.
///
/// Skipped unless BSC_RPC_URL is set. It forks the latest block unless BSC_FORK_BLOCK pins one;
/// a pinned old block needs an archive RPC, since public nodes serve only recent state. The
/// default wallets are two public Agent ID holders; override them with your own:
///
///   export BSC_RPC_URL=...                 # any BSC RPC; the latest block is used
///   export BSC_FORK_BLOCK=136034546        # optional: pin a block (archive RPC)
///   export FORK_OPERATOR=0x...             # optional: an Agent ID holder
///   export FORK_CUSTOMER=0x...             # optional: a different Agent ID holder
///   forge test --match-contract BscForkTest -vv
contract BscForkTest is Test {
    address constant REGISTRY = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;

    address constant SAFE = address(0x5AFE5AFE);
    address constant NON_HOLDER = address(0xBAD0BAD0BAD0);
    bytes32 constant TERMS = keccak256("t");
    bytes32 constant TRANSFER_TOPIC = keccak256("Transfer(address,address,uint256)");

    JobVault vault;
    address op;
    address cust;
    bool forked;
    uint256 vaultBase; // USDT already held at the vault's address on the fork, if any

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        uint256 forkBlock = vm.envOr("BSC_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, forkBlock);
        forked = true;

        op = vm.envOr("FORK_OPERATOR", address(0x8e3E2602C762629C5cBFf43eE1F44f9Dca5bdB89));
        cust = vm.envOr("FORK_CUSTOMER", address(0xc4dAc9e9B2F0243C5314e6a9a5739EeDDB29Bac0));

        vault = new JobVault(USDT, REGISTRY, SAFE);
        vaultBase = IERC20(USDT).balanceOf(address(vault));

        // The two Safe transactions of the runbook.
        vm.startPrank(SAFE);
        vault.setMaxJobPayment(5e18);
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
        vault.createJob(bytes32(uint256(1)), cust, NON_HOLDER, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
    }

    /// A 3.00 job funded with an exact approval of the real token.
    function _fundedJob(uint256 salt) internal returns (bytes32 id) {
        vm.prank(op);
        id = vault.createJob(bytes32(salt), cust, op, 3e18, 3e18, TERMS, uint64(block.timestamp + 1 days));
        deal(USDT, cust, 3e18);
        vm.startPrank(cust);
        IERC20(USDT).approve(address(vault), 3e18);
        vault.fund(id);
        vm.stopPrank();
        assertEq(IERC20(USDT).allowance(cust, address(vault)), 0);
        assertEq(IERC20(USDT).balanceOf(address(vault)) - vaultBase, 3e18);
    }

    /// The real token logged exactly one Transfer, from the vault to `to`, of `amount`.
    function _assertOneTransferFromVault(Vm.Log[] memory logs, address to, uint256 amount) internal view {
        uint256 n;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == USDT && logs[i].topics[0] == TRANSFER_TOPIC) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), address(vault));
                assertEq(address(uint160(uint256(logs[i].topics[2]))), to);
                assertEq(abi.decode(logs[i].data, (uint256)), amount);
                n++;
            }
        }
        assertEq(n, 1, "exactly one USDT transfer");
    }

    function test_fork_fullJob_releaseThenSettle_creditRises() public onlyFork {
        IERC20 t = IERC20(USDT);
        uint256 opId = vault.agentIdOf(op);
        uint256 opBefore = t.balanceOf(op);
        uint256 safeBefore = t.balanceOf(SAFE);

        bytes32 id = _fundedJob(1);

        // ask 1.50, decline with a suggestion of 1.00, ask 1.00, release 1.00
        vm.prank(op);
        assertEq(vault.requestAdvance(id, 1.5e18, keccak256("ask-1")), 1);
        vm.prank(cust);
        vault.declineAdvance(id, 1, 1e18, bytes32(0));
        vm.prank(op);
        assertEq(vault.requestAdvance(id, 1e18, bytes32(0)), 2);

        vm.recordLogs();
        vm.prank(cust);
        vault.releaseAdvance(id, 2, 1e18, bytes32(0));
        _assertOneTransferFromVault(vm.getRecordedLogs(), op, 1e18);
        assertEq(t.balanceOf(op) - opBefore, 1e18);
        assertEq(t.balanceOf(address(vault)) - vaultBase, 2e18);
        assertEq(vault.totalEscrowed(), 2e18);

        vm.startPrank(op);
        vault.startWork(id);
        vault.recordExpense(id, 0.25e18, keccak256("receipt"));
        vault.submitDelivery(id, keccak256("deliverable"));
        vm.stopPrank();

        // At acceptance the real token moves the rest of the price, vault -> operator, once.
        vm.recordLogs();
        vm.prank(cust);
        vault.acceptDelivery(id);
        _assertOneTransferFromVault(vm.getRecordedLogs(), op, 2e18);

        assertEq(t.balanceOf(op) - opBefore, 3e18);
        assertEq(t.balanceOf(cust), 0);
        assertEq(t.balanceOf(address(vault)), vaultBase);
        assertEq(t.balanceOf(SAFE), safeBefore);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.acceptedJobs(opId), 1);
        assertEq(vault.advanceRate(opId), 5500);
        assertEq(vault.idLimit(opId), 2.3e18);
    }

    function test_fork_refundAfterRelease_writeOffOnAgentId() public onlyFork {
        IERC20 t = IERC20(USDT);
        uint256 opId = vault.agentIdOf(op);
        uint256 custId = vault.agentIdOf(cust);
        uint256 opBefore = t.balanceOf(op);

        bytes32 id = _fundedJob(2);
        vm.prank(op);
        uint8 n = vault.requestAdvance(id, 1.5e18, bytes32(0));
        vm.prank(cust);
        vault.releaseAdvance(id, n, 1.5e18, bytes32(0));
        vm.prank(op);
        vault.refund(id);

        // The customer gets back what was still in escrow; the operator keeps the release.
        assertEq(t.balanceOf(cust), 1.5e18);
        assertEq(t.balanceOf(op) - opBefore, 1.5e18);
        assertEq(t.balanceOf(address(vault)), vaultBase);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.writtenOffJobs(opId), 1);
        assertEq(vault.penaltyJobs(opId), 1);
        assertEq(vault.writtenOffPrincipal(opId), 1.5e18);
        assertEq(vault.customerSideWriteOffJobs(custId), 1);
        assertEq(vault.customerSideWriteOffPrincipal(custId), 1.5e18);
        assertEq(vault.totalWrittenOff(), 1.5e18);
        assertEq(vault.advanceRate(opId), 3500);
        assertEq(vault.idHeadroom(opId), 0.3e18);
        assertEq(vault.creditOf(op).lostPrincipal, 1.5e18);
    }
}
