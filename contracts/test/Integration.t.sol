// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";
import {CreditGatedList} from "../examples/CreditGatedList.sol";

/// The read-only integration interface and the example consumer, against the real FloatPool
/// from the shared fixture.
contract IntegrationTest is Base {
    event Joined(address indexed account, uint256 indexed agentId);

    IFloatlineCredit credit;
    CreditGatedList list;
    uint256 alice;
    uint256 carol;

    function setUp() public override {
        super.setUp();
        credit = IFloatlineCredit(address(pool));
        list = new CreditGatedList(credit, 1);
        alice = _id("alice");
        carol = _id("carol");
    }

    // ── The interface matches FloatPool ──

    function test_selectors_matchFloatPool() public pure {
        assertEq(IFloatlineCredit.agentIdOf.selector, AgentIdGate.agentIdOf.selector);
        assertEq(IFloatlineCredit.creditOf.selector, FloatPool.creditOf.selector);
        assertEq(IFloatlineCredit.advanceRate.selector, FloatPool.advanceRate.selector);
        assertEq(IFloatlineCredit.idLimit.selector, FloatPool.idLimit.selector);
        assertEq(IFloatlineCredit.idHeadroom.selector, FloatPool.idHeadroom.selector);
    }

    /// Every interface function answers on a plain FloatPool (not the test harness) with a
    /// return of the declared size. This also covers the public mapping getters, whose
    /// selectors Solidity does not expose on the contract type.
    function test_everyFunction_answersOnAPlainFloatPool() public {
        FloatPool plain = new FloatPool(address(usdt), address(registry), SAFE);
        bytes[12] memory calls = [
            abi.encodeCall(IFloatlineCredit.agentIdOf, (OP)),
            abi.encodeCall(IFloatlineCredit.creditOf, (OP)),
            abi.encodeCall(IFloatlineCredit.advanceRate, (alice)),
            abi.encodeCall(IFloatlineCredit.idLimit, (alice)),
            abi.encodeCall(IFloatlineCredit.idHeadroom, (alice)),
            abi.encodeCall(IFloatlineCredit.acceptedJobs, (alice)),
            abi.encodeCall(IFloatlineCredit.repaidJobs, (alice)),
            abi.encodeCall(IFloatlineCredit.writtenOffJobs, (alice)),
            abi.encodeCall(IFloatlineCredit.writtenOffPrincipal, (alice)),
            abi.encodeCall(IFloatlineCredit.idOutstanding, (alice)),
            abi.encodeCall(IFloatlineCredit.customerSideWriteOffJobs, (carol)),
            abi.encodeCall(IFloatlineCredit.customerSideWriteOffPrincipal, (carol))
        ];
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = address(plain).staticcall(calls[i]);
            assertTrue(ok);
            assertEq(ret.length, i == 1 ? 8 * 32 : 32);
        }
        assertEq(IFloatlineCredit(address(plain)).creditOf(OP).rateBps, 5000);
        assertEq(IFloatlineCredit(address(plain)).idLimit(alice), 1.8e18);
    }

    /// The struct decodes field for field the same as FloatPool's own return value.
    function test_creditOf_decodesLikeFloatPool() public {
        _cycle(OP, CUST, 3e18);
        bytes32 open = _funded(OP, CUST2, 3e18);
        _draw(open);

        IFloatlineCredit.Credit memory a = credit.creditOf(OP);
        FloatPool.Credit memory b = pool.creditOf(OP);
        assertEq(keccak256(abi.encode(a)), keccak256(abi.encode(b)));
        assertEq(a.agentId, alice);
        assertEq(a.rateBps, 5500);
        assertEq(a.grossLimit, 2.3e18);
        assertEq(a.outstanding, 1.65e18);
        assertEq(a.headroom, 2.3e18 - 1.65e18);
        assertEq(a.creditedRepayments, 1);
        assertEq(a.writeOffs, 0);
        assertEq(a.lostPrincipal, 0);
    }

    function test_scalarViews_matchFloatPool_afterAWriteOff() public {
        _cycle(OP, CUST, 3e18);
        uint256 lost = _loss(OP, CUST2, 3e18);

        assertEq(credit.agentIdOf(OP), alice);
        assertEq(credit.advanceRate(alice), pool.advanceRate(alice));
        assertEq(credit.advanceRate(alice), 4000);  // 5000 + 500 - 1500
        assertEq(credit.idLimit(alice), 2.3e18);
        assertEq(credit.idHeadroom(alice), 2.3e18 - lost);
        assertEq(credit.acceptedJobs(alice), 1);
        assertEq(credit.repaidJobs(alice), 1);
        assertEq(credit.writtenOffJobs(alice), 1);
        assertEq(credit.writtenOffPrincipal(alice), lost);
        assertEq(credit.idOutstanding(alice), 0);
        assertEq(credit.customerSideWriteOffJobs(_id("dave")), 1);
        assertEq(credit.customerSideWriteOffPrincipal(_id("dave")), lost);
        assertEq(credit.customerSideWriteOffJobs(carol), 0);
    }

    function test_nonHolder_readsAsAllZero() public view {
        IFloatlineCredit.Credit memory c = credit.creditOf(NOBODY);
        assertEq(c.agentId, 0);
        assertEq(c.rateBps, 0);
        assertEq(c.grossLimit, 0);
        assertEq(credit.agentIdOf(NOBODY), 0);
    }

    // ── The example consumer: pass ──

    function test_example_passes_afterOneCreditedRepayment() public {
        _cycle(OP, CUST, 3e18);
        assertEq(list.eligible(OP), alice);

        vm.expectEmit(true, true, false, false, address(list));
        emit Joined(OP, alice);
        vm.prank(OP);
        list.join();
        assertTrue(list.joined(alice));

        vm.prank(OP);
        vm.expectRevert(CreditGatedList.AlreadyJoined.selector);
        list.join();
    }

    /// Credit follows the Agent ID, so a new wallet holding the same ID can neither join twice
    /// nor escape the record.
    function test_example_keysByAgentId_notWallet() public {
        _cycle(OP, CUST, 3e18);
        vm.prank(OP);
        list.join();

        address newWallet = address(0xA11CE2);
        registry.clear(OP);
        registry.setHandle(newWallet, "alice");
        assertEq(list.eligible(newWallet), alice);
        vm.prank(newWallet);
        vm.expectRevert(CreditGatedList.AlreadyJoined.selector);
        list.join();
    }

    // ── The example consumer: refuse ──

    function test_example_refuses_nonHolder() public {
        vm.expectRevert(CreditGatedList.NoAgentId.selector);
        list.eligible(NOBODY);
        vm.prank(NOBODY);
        vm.expectRevert(CreditGatedList.NoAgentId.selector);
        list.join();
    }

    function test_example_refuses_newHolder() public {
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.NotEnoughRepayments.selector, uint32(0), uint32(1)));
        list.join();
    }

    /// A repayment below 1 USDT of principal is counted in repaidJobs but earns no credit.
    function test_example_refuses_uncreditedRepayment() public {
        bytes32 id = _create(OP, CUST, 3e18, 0.9e18);  // the budget caps the advance at 0.9
        _fund(id);
        assertEq(_draw(id), 0.9e18);
        _deliver(id);
        _accept(id);
        assertEq(credit.repaidJobs(alice), 1);
        assertEq(credit.acceptedJobs(alice), 0);

        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.NotEnoughRepayments.selector, uint32(0), uint32(1)));
        list.join();
    }

    function test_example_refuses_afterAWriteOff() public {
        _cycle(OP, CUST, 3e18);
        _loss(OP, CUST2, 3e18);
        assertEq(credit.creditOf(OP).creditedRepayments, 1);

        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, uint32(1)));
        list.join();
    }

    function test_example_writeOff_followsTheIdToANewWallet() public {
        _cycle(OP, CUST, 3e18);
        _loss(OP, CUST2, 3e18);

        address newWallet = address(0xA11CE2);
        registry.clear(OP);
        registry.setHandle(newWallet, "alice");
        vm.prank(newWallet);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, uint32(1)));
        list.join();
    }

    /// If the registry cannot answer, the account reads as having no Agent ID, so the example
    /// refuses rather than letting anyone through.
    function test_example_refuses_whenRegistryDown() public {
        _cycle(OP, CUST, 3e18);
        registry.setBroken(true);
        vm.prank(OP);
        vm.expectRevert(CreditGatedList.NoAgentId.selector);
        list.join();
    }
}
