// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";
import {CreditGatedList} from "../examples/CreditGatedList.sol";

/// The read-only integration interface and the example consumer, against the real JobVault
/// from the shared fixture.
contract IntegrationTest is Base {
    event Joined(address indexed account, uint256 indexed agentId);

    IFloatlineCredit credit;
    CreditGatedList list;
    uint256 alice;
    uint256 carol;

    function setUp() public override {
        super.setUp();
        credit = IFloatlineCredit(address(vault));
        list = new CreditGatedList(credit, 1);
        alice = _id("alice");
        carol = _id("carol");
    }

    /// The operator asks for `ask`; the customer releases `amount` of it.
    function _askAndRelease(bytes32 id, uint256 ask, uint256 amount) internal {
        (address cust, address op,) = _partiesPay(id);
        vm.prank(op);
        uint8 askNo = vault.requestAdvance(id, ask, bytes32(0));
        vm.prank(cust);
        vault.releaseAdvance(id, askNo, amount, bytes32(0));
    }

    /// A release of 0.60 that the operator then refunds: a write-off below 1 USDT.
    function _smallLoss(address op, address cust) internal returns (uint256 lost) {
        bytes32 id = _funded(op, cust, 3e18);
        lost = 0.6e18;
        _askAndRelease(id, 1.5e18, lost);
        vm.prank(op);
        vault.refund(id);
    }

    // ── The interface matches JobVault ──

    function test_selectors_matchJobVault() public pure {
        // agentIdOf is inherited from AgentIdGate, so its selector is read from there.
        assertEq(IFloatlineCredit.agentIdOf.selector, AgentIdGate.agentIdOf.selector);
        assertEq(IFloatlineCredit.creditOf.selector, JobVault.creditOf.selector);
        assertEq(IFloatlineCredit.advanceRate.selector, JobVault.advanceRate.selector);
        assertEq(IFloatlineCredit.idLimit.selector, JobVault.idLimit.selector);
        assertEq(IFloatlineCredit.idHeadroom.selector, JobVault.idHeadroom.selector);
    }

    /// Every interface function answers on a plain JobVault (not the test harness) with a
    /// return of the declared size. This also covers the public mapping getters, whose
    /// selectors Solidity does not expose on the contract type.
    function test_everyFunction_answersOnAPlainJobVault() public {
        JobVault plain = new JobVault(address(usdt), address(registry), SAFE);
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

    /// The struct decodes field for field the same as JobVault's own return value.
    function test_creditOf_decodesLikeJobVault() public {
        _cycle(OP, CUST, 3e18);
        bytes32 open = _funded(OP, CUST2, 3e18);
        _draw(open);

        IFloatlineCredit.Credit memory a = credit.creditOf(OP);
        JobVault.Credit memory b = vault.creditOf(OP);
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

    /// A write-off of at least 1 USDT (here 1.65): it counts as a write-off and as a penalty.
    function test_scalarViews_matchJobVault_afterAWriteOff() public {
        _cycle(OP, CUST, 3e18);
        uint256 lost = _loss(OP, CUST2, 3e18);
        assertEq(lost, 1.65e18);

        assertEq(credit.agentIdOf(OP), alice);
        assertEq(credit.advanceRate(alice), vault.advanceRate(alice));
        assertEq(credit.advanceRate(alice), 4000);  // min(8500, 5000 + 500) - 1500
        assertEq(credit.idLimit(alice), 2.3e18);
        assertEq(credit.idHeadroom(alice), 2.3e18 - lost);
        assertEq(credit.acceptedJobs(alice), 1);
        assertEq(credit.repaidJobs(alice), 1);
        assertEq(credit.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(credit.writtenOffPrincipal(alice), lost);
        assertEq(credit.idOutstanding(alice), 0);
        assertEq(credit.customerSideWriteOffJobs(_id("dave")), 1);
        assertEq(credit.customerSideWriteOffPrincipal(_id("dave")), lost);
        assertEq(credit.customerSideWriteOffJobs(carol), 0);
    }

    /// A write-off below 1 USDT (0.60): it counts in writeOffs and lostPrincipal and takes the
    /// amount off the headroom, but it is not a penalty, so the rate does not move.
    function test_scalarViews_afterASmallWriteOff_countButNoPenalty() public {
        _cycle(OP, CUST, 3e18);
        uint256 lost = _smallLoss(OP, CUST2);

        assertEq(credit.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 0);
        assertEq(credit.writtenOffPrincipal(alice), lost);
        assertEq(credit.advanceRate(alice), 5500);
        assertEq(credit.idLimit(alice), 2.3e18);
        assertEq(credit.idHeadroom(alice), 2.3e18 - lost);
        assertEq(credit.idOutstanding(alice), 0);
        assertEq(credit.customerSideWriteOffJobs(_id("dave")), 1);
        assertEq(credit.customerSideWriteOffPrincipal(_id("dave")), lost);

        IFloatlineCredit.Credit memory c = credit.creditOf(OP);
        assertEq(c.creditedRepayments, 1);
        assertEq(c.writeOffs, 1);
        assertEq(c.lostPrincipal, lost);
        assertEq(c.rateBps, 5500);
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

    /// A settlement of a release below 1 USDT is counted in repaidJobs but gets no credit.
    function test_example_refuses_uncreditedRepayment() public {
        bytes32 id = _create(OP, CUST, 3e18, 0.9e18);  // the budget caps the release at 0.9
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
        uint256 lost = _loss(OP, CUST2, 3e18);
        assertEq(credit.creditOf(OP).creditedRepayments, 1);

        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, lost));
        list.join();
    }

    /// The example's policy is "never had a write-off", so it checks lostPrincipal == 0 and a
    /// 0.60 write-off, which does not move the rate, still excludes the ID.
    function test_example_refuses_afterASmallWriteOff() public {
        _cycle(OP, CUST, 3e18);
        assertEq(list.eligible(OP), alice);
        uint256 lost = _smallLoss(OP, CUST2);
        assertEq(credit.advanceRate(alice), 5500);

        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, lost));
        list.eligible(OP);
        vm.prank(OP);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, 0.6e18));
        list.join();
        assertFalse(list.joined(alice));
    }

    function test_example_writeOff_followsTheIdToANewWallet() public {
        _cycle(OP, CUST, 3e18);
        uint256 lost = _loss(OP, CUST2, 3e18);

        address newWallet = address(0xA11CE2);
        registry.clear(OP);
        registry.setHandle(newWallet, "alice");
        vm.prank(newWallet);
        vm.expectRevert(abi.encodeWithSelector(CreditGatedList.HasWriteOff.selector, lost));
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
