// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";

/// The negotiation one move at a time: every check of requestAdvance, declineAdvance and
/// releaseAdvance in its order, the amount boundaries one base unit either side, the 1 USDT
/// credit and penalty line, the exits of an unresolved dispute, and releasable checked against
/// the call each blocker code predicts. Smoke.t.sol covers the main paths; the cases here
/// extend it and do not repeat what it already asserts.
contract NegotiationTest is Base {
    address constant OP3 = address(0x0903);   // "gus"
    address constant OP4 = address(0x0904);   // "hana"
    address constant CUST4 = address(0xC004); // "ivan"

    uint256 alice;
    uint256 bob;
    uint256 carol;
    uint256 dave;
    uint256 erin;
    uint256 gus;
    uint256 hana;

    function setUp() public override {
        super.setUp();
        registry.setHandle(OP3, "gus");
        registry.setHandle(OP4, "hana");
        registry.setHandle(CUST4, "ivan");
        alice = _id("alice");
        bob = _id("bob");
        carol = _id("carol");
        dave = _id("dave");
        erin = _id("erin");
        gus = _id("gus");
        hana = _id("hana");
    }

    // ─────────────────────────────────────────────────────────────────────
    // Helpers
    // ─────────────────────────────────────────────────────────────────────

    /// Revert data of an error that takes no arguments.
    function _e(bytes4 selector) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(selector);
    }

    function _books() internal view {
        assertEq(usdt.balanceOf(address(vault)), vault.totalEscrowed(), "vault balance == totalEscrowed");
    }

    function _pause(bool value) internal {
        vm.prank(SAFE);
        vault.setPaused(value);
    }

    function _ask(bytes32 id, uint256 amount) internal returns (uint8 askNo) {
        (, address op,) = _partiesPay(id);
        vm.prank(op);
        askNo = vault.requestAdvance(id, amount, bytes32(0));
    }

    function _release(bytes32 id, uint8 askNo, uint256 amount) internal {
        (address cust,,) = _partiesPay(id);
        vm.prank(cust);
        vault.releaseAdvance(id, askNo, amount, bytes32(0));
    }

    function _decline(bytes32 id, uint8 askNo, uint256 suggested) internal {
        (address cust,,) = _partiesPay(id);
        vm.prank(cust);
        vault.declineAdvance(id, askNo, suggested, bytes32(0));
    }

    /// The operator asks for `amount` and the customer releases all of it.
    function _askRelease(bytes32 id, uint256 amount) internal {
        _release(id, _ask(id, amount), amount);
    }

    function _askFails(address caller, bytes32 id, uint256 amount, bytes memory err) internal {
        vm.prank(caller);
        vm.expectRevert(err);
        vault.requestAdvance(id, amount, bytes32(0));
    }

    function _releaseFails(address caller, bytes32 id, uint8 askNo, uint256 amount, bytes memory err) internal {
        vm.prank(caller);
        vm.expectRevert(err);
        vault.releaseAdvance(id, askNo, amount, bytes32(0));
    }

    function _declineFails(address caller, bytes32 id, uint8 askNo, uint256 suggested, bytes memory err) internal {
        vm.prank(caller);
        vm.expectRevert(err);
        vault.declineAdvance(id, askNo, suggested, bytes32(0));
    }

    function _refundFails(address caller, bytes32 id, bytes memory err) internal {
        vm.prank(caller);
        vm.expectRevert(err);
        vault.refund(id);
    }

    function _start(bytes32 id) internal {
        (, address op,) = _partiesPay(id);
        vm.prank(op);
        vault.startWork(id);
    }

    function _submit(bytes32 id) internal {
        (, address op,) = _partiesPay(id);
        vm.prank(op);
        vault.submitDelivery(id, keccak256(abi.encode("delivery", id)));
    }

    /// The customer posts a funded job with a budget equal to the price.
    function _post(address cust, uint256 pay) internal returns (bytes32 id) {
        usdt.mint(cust, pay);
        vm.startPrank(cust);
        usdt.approve(address(vault), pay);
        id = vault.postJob(bytes32(++salt), pay, pay, TERMS, uint64(block.timestamp + 1 days));
        vm.stopPrank();
    }

    function _claimed(address op, address cust, uint256 pay) internal returns (bytes32 id) {
        id = _post(cust, pay);
        vm.prank(op);
        vault.claimJob(id, TERMS);
    }

    /// A 3.00 job with `released` released early, delivered, then disputed by the customer.
    function _disputed(bytes32 id, uint256 released) internal returns (bytes32) {
        (address cust,,) = _partiesPay(id);
        _release(id, _ask(id, 1.5e18), released);
        _deliver(id);
        vm.prank(cust);
        vault.dispute(id);
        return id;
    }

    function _advance(bytes32 id) internal view returns (uint256 openAsk, uint256 released, uint8 asks) {
        (uint128 o, uint128 r, uint8 n) = vault.advances(id);
        return (o, r, n);
    }

    /// Index of the vault's first log with this topic, or type(uint256).max.
    function _find(Vm.Log[] memory logs, bytes32 topic) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == topic) return i;
        }
        return type(uint256).max;
    }

    /// Successful negotiation moves on one job among these logs: asks, declines and releases.
    function _negotiationMoves(Vm.Log[] memory logs, bytes32 id) internal view returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(vault) || logs[i].topics.length < 2 || logs[i].topics[1] != id) continue;
            bytes32 t = logs[i].topics[0];
            if (
                t == JobVault.AdvanceRequested.selector || t == JobVault.AdvanceDeclined.selector
                    || t == JobVault.AdvanceReleased.selector
            ) ++n;
        }
    }

    function _blockers(JobVault.AdvanceQuote memory q, uint8 askBlocker, uint8 releaseBlocker) internal pure {
        assertEq(q.askBlocker, askBlocker, "askBlocker");
        assertEq(q.releaseBlocker, releaseBlocker, "releaseBlocker");
    }

    /// A job outside the asking window: releasable says 2 on both sides with no cap terms, the
    /// operator's ask reverts with `askErr`, and the customer's release reverts InvalidStatus.
    function _notLive(bytes32 id, address op, address cust, bytes memory askErr)
        internal
        returns (JobVault.AdvanceQuote memory q)
    {
        q = vault.releasable(id);
        _blockers(q, 2, 2);
        assertEq(q.cap, 0);
        assertEq(q.byRate, 0);
        assertEq(q.headroom, 0);
        assertEq(q.budget, 0);
        assertEq(q.rateBps, 0);
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);
        _askFails(op, id, 0.1e18, askErr);
        _releaseFails(cust, id, q.asks, 0.1e18, _e(JobVault.InvalidStatus.selector));
    }

    /// After a job's last negotiation move: no ask, decline or release succeeds on any askNo.
    function _noMoveLeft(bytes32 id, bytes memory askErr) internal {
        (address cust, address op,) = _partiesPay(id);
        _askFails(op, id, 0.1e18, askErr);
        for (uint8 n; n <= 4; ++n) {
            _declineFails(cust, id, n, 0, _e(JobVault.NoOpenAsk.selector));
            _releaseFails(cust, id, n, 0.1e18, _e(JobVault.NoOpenAsk.selector));
        }
    }

    /// Sum over these jobs of (price - released) for every job that still holds escrow.
    function _liveLiabilities(bytes32[4] memory ids) internal view returns (uint256 sum) {
        for (uint256 k; k < ids.length; ++k) {
            JobVault.Job memory j = vault.getJob(ids[k]);
            if (
                j.status == JobVault.JobStatus.Posted || j.status == JobVault.JobStatus.Funded
                    || j.status == JobVault.JobStatus.InProgress || j.status == JobVault.JobStatus.Delivered
            ) {
                (, uint256 released,) = _advance(ids[k]);
                sum += j.customerPayment - released;
            }
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Ask
    // ─────────────────────────────────────────────────────────────────────

    function test_ask_eventCarriesAmountAskNoCapAndRate_whicheverTermBinds() public {
        // The budget binds: min(1.50, 1.80, 0.50).
        bytes32 a = _create(OP, CUST, 3e18, 0.5e18);
        _fund(a);
        JobVault.AdvanceQuote memory q = vault.releasable(a);
        assertEq(q.cap, 0.5e18);
        assertEq(q.byRate, 1.5e18);
        assertEq(q.headroom, 1.8e18);
        assertEq(q.budget, 0.5e18);
        _askFails(OP, a, 0.5e18 + 1, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.5e18));
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceRequested(a, alice, 1, 0.5e18, 0.5e18, 5000, keccak256("budget"));
        vm.prank(OP);
        assertEq(vault.requestAdvance(a, 0.5e18, keccak256("budget")), 1);

        // The rate binds after two credits: min(3.00 x 60%, 2.80, 3.00) = 1.80. The event
        // names the cap, not the amount asked.
        vault.setHistory(bob, 2, 0, 0);
        bytes32 b = _funded(OP2, CUST2, 3e18);
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceRequested(b, bob, 1, 1e18, 1.8e18, 6000, bytes32(0));
        assertEq(_ask(b, 1e18), 1);
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceRequested(b, bob, 2, 1.8e18, 1.8e18, 6000, keccak256("whole cap"));
        vm.prank(OP2);
        assertEq(vault.requestAdvance(b, 1.8e18, keccak256("whole cap")), 2);
        (uint256 openAsk,, uint8 asks) = _advance(b);
        assertEq(openAsk, 1.8e18);
        assertEq(asks, 2);

        // The headroom binds: 1.50 lost earlier leaves 0.30.
        vault.setHistory(gus, 0, 0, 1.5e18);
        bytes32 c = _funded(OP3, CUST3, 3e18);
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceRequested(c, gus, 1, 0.3e18, 0.3e18, 5000, bytes32(0));
        assertEq(_ask(c, 0.3e18), 1);

        // One base unit under MIN_ADVANCE, and zero, are too small; MIN_ADVANCE itself is fine.
        _askFails(OP3, c, 0.1e18 - 1, _e(JobVault.AdvanceTooSmall.selector));
        _askFails(OP3, c, 0, _e(JobVault.AdvanceTooSmall.selector));
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceRequested(c, gus, 2, 0.1e18, 0.3e18, 5000, bytes32(0));
        assertEq(_ask(c, 0.1e18), 2);

        // With the cap itself under MIN_ADVANCE, an amount under both is AdvanceTooSmall,
        // which is checked before the cap.
        vault.setHistory(hana, 0, 0, 1.75e18);
        bytes32 d = _funded(OP4, CUST4, 3e18);
        assertEq(vault.releasable(d).cap, 0.05e18);
        _askFails(OP4, d, 0.05e18, _e(JobVault.AdvanceTooSmall.selector));
        _books();
    }

    function test_ask_agentIdRequired_beforeAnyOtherError() public {
        bytes32 unknown = keccak256("no such job");

        // No Agent ID, an unknown job and a zero amount: the caller's missing ID comes first.
        _askFails(NOBODY, unknown, 0, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));

        bytes32 id = _funded(OP, CUST, 3e18);
        // Before NotAuthorized, for a stranger and for the Safe, which holds no Agent ID.
        _askFails(NOBODY, id, 1e18, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, NOBODY));
        _askFails(SAFE, id, 1e18, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, SAFE));

        // The job's own operator after its handle lapsed: before UnknownJob, IdentityMismatch
        // and the amount.
        registry.clear(OP);
        _askFails(OP, id, 0, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, OP));
        _askFails(OP, unknown, 0, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, OP));
        registry.setHandle(OP, "alice");

        // A registry that cannot answer is reported as such, also before UnknownJob.
        registry.setBroken(true);
        _askFails(OP, unknown, 0, _e(AgentIdGate.RegistryUnavailable.selector));
        registry.setBroken(false);

        assertEq(_ask(id, 1e18), 1);
    }

    function test_ask_onlyTheJobsOperator() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        bytes memory na = _e(JobVault.NotAuthorized.selector);
        _askFails(CUST, id, 1e18, na); // the customer
        _askFails(OP2, id, 1e18, na);  // another holder
        // UnknownJob comes before NotAuthorized.
        _askFails(OP2, keccak256("no such job"), 1e18, _e(JobVault.UnknownJob.selector));

        // The caller is checked before the status: a stranger to a delivered job is NotAuthorized.
        bytes32 done = _funded(OP2, CUST2, 3e18);
        _deliver(done);
        _askFails(OP, done, 1e18, na);

        // A posted job nobody has claimed has no operator, so nobody can ask on it.
        bytes32 p = _post(CUST3, 3e18);
        _askFails(OP3, p, 1e18, na);
        _askFails(CUST3, p, 1e18, na);
        // Once claimed, its operator can.
        vm.prank(OP3);
        vault.claimJob(p, TERMS);
        assertEq(_ask(p, 1e18), 1);
        (uint256 openAsk,,) = _advance(id);
        assertEq(openAsk, 0);
    }

    function test_ask_identityMismatch_onEitherSide() public {
        bytes32 id = _funded(OP, CUST, 3e18);

        registry.setHandle(OP, "alice-renamed");
        _askFails(OP, id, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, OP));
        // Both changed: the caller is checked first.
        registry.setHandle(CUST, "carol-renamed");
        _askFails(OP, id, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, OP));
        registry.setHandle(OP, "alice");
        _askFails(OP, id, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, CUST));
        // releasable reads no registry, so it cannot see the change; the ask does.
        _blockers(vault.releasable(id), 0, 8);
        // A customer with no Agent ID at all.
        registry.clear(CUST);
        _askFails(OP, id, 1e18, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, CUST));
        registry.setHandle(CUST, "carol");

        // Identity comes before the status: on a delivered job a changed customer is reported.
        bytes32 d = _funded(OP2, CUST2, 3e18);
        _deliver(d);
        registry.setHandle(CUST2, "dave-renamed");
        _askFails(OP2, d, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, CUST2));
        registry.setHandle(CUST2, "dave");
        _askFails(OP2, d, 1e18, _e(JobVault.InvalidStatus.selector));

        assertEq(_ask(id, 1e18), 1);
    }

    function test_askAndRelease_allowedInProgress() public {
        // Asked while Funded; starting work leaves the open ask answerable.
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_ask(id, 1.2e18), 1);
        _start(id);
        assertEq(uint8(vault.jobStatus(id)), uint8(JobVault.JobStatus.InProgress));
        _blockers(vault.releasable(id), 0, 0);

        // A replacement while InProgress, then the release.
        assertEq(_ask(id, 1e18), 2);
        _release(id, 2, 1e18);
        assertEq(usdt.balanceOf(OP), 1e18);

        // A first ask made only after work started.
        bytes32 id2 = _funded(OP2, CUST2, 3e18);
        _start(id2);
        _blockers(vault.releasable(id2), 0, 8);
        _release(id2, _ask(id2, 1.5e18), 1.5e18);
        assertEq(usdt.balanceOf(OP2), 1.5e18);

        // The expense budget is accounting only: recording spend moves no money.
        vm.prank(OP);
        vault.recordExpense(id, 0.5e18, keccak256("receipt-1"));
        _submit(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP), 3e18);
        _books();
    }

    function test_ask_refusedFromTheDeadline_oneSecondBeforeIsFine() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _start(id);
        uint64 deadline = vault.jobDeadline(id);

        vm.warp(deadline - 1);
        assertEq(_ask(id, 1e18), 1);

        vm.warp(deadline);
        _askFails(OP, id, 1e18, _e(JobVault.JobDeadlinePassed.selector));
        _askFails(OP, id, 0, _e(JobVault.JobDeadlinePassed.selector)); // before AdvanceTooSmall
        // On the release the deadline comes before the ask checks: a stale askNo or an amount
        // above the ask still reports the deadline.
        _releaseFails(CUST, id, 2, 1e18, _e(JobVault.JobDeadlinePassed.selector));
        _releaseFails(CUST, id, 1, 1e18 + 1, _e(JobVault.JobDeadlinePassed.selector));

        // The ask lapsed unanswered: the refund returns the whole price, nothing is written off.
        vm.prank(OP);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        assertEq(vault.writtenOffJobs(alice), 0);
        _books();
    }

    function test_askLimit_onTheFourthAsk_duplicateAdvanceComesFirst() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_ask(id, 1e18), 1);
        _decline(id, 1, 0);
        assertEq(_ask(id, 1.1e18), 2);
        assertEq(_ask(id, 1.2e18), 3); // replaces #2

        bytes memory limit = _e(JobVault.AskLimit.selector);
        _askFails(OP, id, 1e18, limit);
        _askFails(OP, id, 0, limit);           // before AdvanceTooSmall
        _askFails(OP, id, 1.5e18 + 1, limit);  // before OverAdvanceCap
        // A decline does not give an ask back.
        _decline(id, 3, 0);
        _askFails(OP, id, 1e18, limit);
        (,, uint8 asks) = _advance(id);
        assertEq(asks, 3);

        // Released on ask #3: the next ask is DuplicateAdvance, checked before AskLimit.
        bytes32 id2 = _funded(OP2, CUST2, 3e18);
        _ask(id2, 1e18);
        _ask(id2, 1e18);
        uint8 n = _ask(id2, 1e18);
        assertEq(n, 3);
        _release(id2, n, 1e18);
        _askFails(OP2, id2, 1e18, _e(JobVault.DuplicateAdvance.selector));
        _askFails(OP2, id2, 0, _e(JobVault.DuplicateAdvance.selector));
        _books();
    }

    function test_pause_isTheFirstCheck_onAskAndRelease() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1e18);
        bytes32 unknown = keccak256("no such job");
        bytes memory paused = _e(JobVault.EnforcedPause.selector);

        _pause(true);
        registry.setBroken(true);
        // Every later check would fail too: no Agent ID, unknown job, zero amount, registry down.
        _askFails(NOBODY, unknown, 0, paused);
        _askFails(CUST, id, 0, paused);         // not the operator
        _askFails(OP, id, 1.5e18 + 1, paused);  // over the cap
        _releaseFails(NOBODY, unknown, 9, 0, paused);
        _releaseFails(OP, id, n + 1, 2e18, paused); // wrong caller, stale askNo, above the ask

        // The pause is also checked before the deadline.
        vm.warp(vault.jobDeadline(id));
        _askFails(OP, id, 1e18, paused);
        _releaseFails(CUST, id, n, 1e18, paused);
        // releasable names the deadline instead (code 3 comes before code 6): the pause can be
        // lifted, the deadline cannot.
        _blockers(vault.releasable(id), 3, 3);
        assertEq(usdt.balanceOf(OP), 0);
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Release
    // ─────────────────────────────────────────────────────────────────────

    function test_release_wholeAsk_movesExactlyIt_eventCapIsTheCapBeforeTheRelease() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(vault.releasable(id).cap, 1.5e18);
        uint8 n = _ask(id, 1.5e18);
        uint256 moves = usdt.transferCount();
        uint256 escrowed = vault.totalEscrowed();

        vm.recordLogs();
        vm.prank(CUST);
        vault.releaseAdvance(id, n, 1.5e18, keccak256("release"));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 i = _find(logs, JobVault.AdvanceReleased.selector);
        assertLt(i, logs.length);
        assertEq(logs[i].topics[1], id);
        assertEq(logs[i].topics[2], bytes32(alice));
        assertEq(logs[i].topics[3], bytes32(carol));
        (uint8 askNo, uint256 amount, uint256 cap, uint16 rate, bytes32 note) =
            abi.decode(logs[i].data, (uint8, uint256, uint256, uint16, bytes32));
        assertEq(askNo, n);
        assertEq(amount, 1.5e18);
        assertEq(cap, 1.5e18); // the cap measured before the money moved...
        assertEq(rate, 5000);
        assertEq(note, keccak256("release"));
        // ...not the cap after it: alice's headroom is now 0.30.
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        assertEq(q.headroom, 0.3e18);
        assertEq(q.cap, 0.3e18);
        _blockers(q, 4, 4);
        assertEq(q.released, 1.5e18);

        // The single transfer comes after the event, from the vault to the operator.
        assertEq(logs[i + 1].emitter, address(usdt));
        assertEq(usdt.transferCount(), moves + 1);
        (address from, address to, uint256 moved) = usdt.transferLog(moves);
        assertEq(from, address(vault));
        assertEq(to, OP);
        assertEq(moved, 1.5e18);
        assertEq(usdt.balanceOf(OP), 1.5e18);
        assertEq(usdt.balanceOf(CUST), 0);
        assertEq(vault.totalEscrowed(), escrowed - 1.5e18);
        assertEq(vault.totalOutstanding(), 1.5e18);
        assertEq(vault.idOutstanding(alice), 1.5e18);
        _books();
    }

    function test_minimumRelease_oneBaseUnitEitherSide() public {
        // Ask 1.50: the minimum is ceil(25%) = 0.375. One unit under fails, one unit over passes.
        bytes32 a = _funded(OP, CUST, 3e18);
        uint8 n = _ask(a, 1.5e18);
        assertEq(vault.releasable(a).minRelease, 0.375e18);
        _releaseFails(CUST, a, n, 0.375e18 - 1, abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.375e18));
        _release(a, n, 0.375e18 + 1);
        (, uint256 released,) = _advance(a);
        assertEq(released, 0.375e18 + 1);

        // Ask 0.40 + 1 unit: 25% rounds up past the 0.10 floor, to 0.10 + 1 unit.
        bytes32 b = _funded(OP, CUST2, 3e18);
        n = _ask(b, 0.4e18 + 1);
        assertEq(vault.releasable(b).minRelease, 0.1e18 + 1);
        _releaseFails(CUST2, b, n, 0.1e18, abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.1e18 + 1));
        _release(b, n, 0.1e18 + 2);

        // Ask exactly 0.40: 25% and the floor meet at 0.10.
        bytes32 c = _funded(OP, CUST3, 3e18);
        n = _ask(c, 0.4e18);
        assertEq(vault.releasable(c).minRelease, 0.1e18);
        _releaseFails(CUST3, c, n, 0.1e18 - 1, abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.1e18));
        _release(c, n, 0.1e18);

        assertEq(usdt.balanceOf(OP), 0.575e18 + 3);
        assertEq(vault.idOutstanding(alice), 0.575e18 + 3);
        _books();
    }

    function test_release_noOpenAsk_beforeAnyAsk_andAfterADecline() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        bytes memory none = _e(JobVault.NoOpenAsk.selector);
        _releaseFails(CUST, id, 0, 0.1e18, none);
        _releaseFails(CUST, id, 1, 0.1e18, none);
        _declineFails(CUST, id, 0, 0, none);

        uint8 n = _ask(id, 1e18);
        _decline(id, n, 0);
        // After a decline the ask is closed: NoOpenAsk on any askNo, before StaleAsk.
        _releaseFails(CUST, id, n, 1e18, none);
        _releaseFails(CUST, id, n + 1, 1e18, none);
        _declineFails(CUST, id, n, 0, none);

        // The next ask opens #2, and #1 is stale (as is #0).
        assertEq(_ask(id, 0.8e18), 2);
        _releaseFails(CUST, id, 1, 0.8e18, _e(JobVault.StaleAsk.selector));
        _releaseFails(CUST, id, 0, 0.8e18, _e(JobVault.StaleAsk.selector));
        _declineFails(CUST, id, 1, 0, _e(JobVault.StaleAsk.selector));
        _release(id, 2, 0.8e18);
        assertEq(usdt.balanceOf(OP), 0.8e18);
        _books();
    }

    function test_release_andDecline_onlyTheCustomer() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1e18);
        bytes memory na = _e(JobVault.NotAuthorized.selector);

        _releaseFails(OP, id, n, 1e18, na);     // the operator it would pay
        _releaseFails(OP2, id, n, 1e18, na);    // another holder
        _releaseFails(SAFE, id, n, 1e18, na);   // the Safe
        // No Agent ID: NotAuthorized, because the caller is checked before any registry read.
        _releaseFails(NOBODY, id, n, 1e18, na);
        // The caller is checked before the ask: wrong caller, stale askNo and above the ask.
        _releaseFails(OP, id, n + 1, 2e18, na);
        _releaseFails(CUST, keccak256("no such job"), n, 1e18, _e(JobVault.UnknownJob.selector));

        _declineFails(OP2, id, n, 0, na);
        _declineFails(SAFE, id, n, 0, na);
        _declineFails(NOBODY, id, n, 0, na);

        _release(id, n, 1e18);
        assertEq(usdt.balanceOf(OP), 1e18);
        assertEq(usdt.balanceOf(SAFE), 0);
        _books();
    }

    function test_release_capRecheckedAfterAWriteOffOnAnotherJob() public {
        vault.setHistory(alice, 4, 0, 0); // 70%, limit 3.80
        bytes32 a = _funded(OP, CUST, 3e18);
        bytes32 b = _funded(OP, CUST2, 3e18);
        uint8 na = _ask(a, 2.1e18);
        _askRelease(b, 1e18);
        assertEq(vault.releasable(a).cap, 2.1e18); // min(2.10, 2.80, 3.00)

        // b walks away: R = 1.00 is a penalty, and alice falls to 55%.
        vm.prank(OP);
        vault.refund(b);
        assertEq(vault.advanceRate(alice), 5500);
        JobVault.AdvanceQuote memory q = vault.releasable(a);
        assertEq(q.cap, 1.65e18);
        assertEq(q.byRate, 1.65e18);
        assertEq(q.headroom, 2.8e18);
        _blockers(q, 0, 0);
        assertEq(q.minRelease, 0.525e18);
        assertEq(q.maxRelease, 1.65e18);

        _releaseFails(CUST, a, na, 2.1e18, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 1.65e18));
        _releaseFails(CUST, a, na, 1.65e18 + 1, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 1.65e18));
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceReleased(a, alice, carol, na, 1.65e18, 1.65e18, 5500, bytes32(0));
        _release(a, na, 1.65e18);
        assertEq(usdt.balanceOf(OP), 2.65e18);
        _books();
    }

    function test_release_identityChecked_customerFirst_afterTheAmountChecks() public {
        bytes32 a = _funded(OP, CUST, 3e18);
        uint8 n = _ask(a, 1e18);
        // A release on another job leaves alice 0.30 of headroom, under this ask.
        _askRelease(_funded(OP, CUST2, 3e18), 1.5e18);

        registry.setHandle(OP, "alice-renamed");
        // releasable reads no registry and still quotes the job.
        _blockers(vault.releasable(a), 0, 0);
        // The amount checks come first...
        _releaseFails(CUST, a, n, 0.25e18 - 1, abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.25e18));
        _releaseFails(CUST, a, n, 1e18 + 1, _e(JobVault.AboveAsk.selector));
        // ...then identity, before the cap (0.30).
        _releaseFails(CUST, a, n, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, OP));
        // Both changed: the customer is checked first.
        registry.setHandle(CUST, "carol-renamed");
        _releaseFails(CUST, a, n, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, CUST));
        registry.setHandle(OP, "alice");
        _releaseFails(CUST, a, n, 1e18, abi.encodeWithSelector(JobVault.IdentityMismatch.selector, CUST));
        registry.setHandle(CUST, "carol");
        // An operator with no Agent ID at all.
        registry.clear(OP);
        _releaseFails(CUST, a, n, 1e18, abi.encodeWithSelector(AgentIdGate.AgentIdRequired.selector, OP));
        registry.setHandle(OP, "alice");

        // Identities restored: now the lowered cap is what stops the full ask.
        _releaseFails(CUST, a, n, 1e18, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.3e18));
        _release(a, n, 0.3e18);
        assertEq(usdt.balanceOf(OP), 1.8e18);
        _books();
    }

    function test_release_neverReadsOrSpendsAnAllowance() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        // A leftover approval from the customer, larger than anything on the job, and a balance.
        usdt.mint(CUST, 10e18);
        vm.prank(CUST);
        usdt.approve(address(vault), 10e18);
        uint8 n = _ask(id, 1.5e18);
        uint256 pulls = usdt.transferFromCalls();

        // From here to the end of the test nothing calls allowance or transferFrom, and the
        // release makes exactly one transfer, from the vault's own balance.
        vm.expectCall(address(usdt), abi.encodeWithSelector(IERC20.allowance.selector), 0);
        vm.expectCall(address(usdt), abi.encodeWithSelector(IERC20.transferFrom.selector), 0);
        vm.expectCall(address(usdt), abi.encodeCall(IERC20.transfer, (OP, 1.5e18)), 1);
        _release(id, n, 1.5e18);

        assertEq(usdt.transferFromCalls(), pulls);
        assertEq(usdt.balanceOf(CUST), 10e18); // the customer's wallet is untouched
        assertEq(usdt.balanceOf(OP), 1.5e18);
        assertEq(usdt.balanceOf(address(vault)), 1.5e18);
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Decline
    // ─────────────────────────────────────────────────────────────────────

    function test_decline_plain_movesNothing_andTheOperatorMayAskAgain() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _start(id); // a decline works InProgress too
        uint8 n = _ask(id, 1.2e18);
        uint256 moves = usdt.transferCount();

        vm.expectEmit(address(vault));
        emit JobVault.AdvanceDeclined(id, carol, n, 1.2e18, 0, keccak256("not yet"));
        vm.prank(CUST);
        vault.declineAdvance(id, n, 0, keccak256("not yet"));

        assertEq(usdt.transferCount(), moves);
        assertEq(vault.totalEscrowed(), 3e18);
        assertEq(vault.totalOutstanding(), 0);
        (uint256 openAsk, uint256 released, uint8 asks) = _advance(id);
        assertEq(openAsk, 0);
        assertEq(released, 0);
        assertEq(asks, 1);
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        _blockers(q, 0, 8);
        assertEq(q.cap, 1.5e18);

        // The same amount again is a new ask with a new number.
        assertEq(_ask(id, 1.2e18), 2);
        _books();
    }

    function test_decline_suggestionBounds() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        uint8 n = _ask(id, 1e18);
        _declineFails(CUST, id, n, 1e18 + 1, _e(JobVault.SuggestionNotLower.selector));
        _declineFails(CUST, id, n, type(uint256).max, _e(JobVault.SuggestionNotLower.selector));
        // One unit under the ask is a valid suggestion.
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceDeclined(id, carol, n, 1e18, 1e18 - 1, bytes32(0));
        _decline(id, n, 1e18 - 1);

        // An ask at the 0.10 minimum leaves no room for a suggestion: only a plain decline.
        n = _ask(id, 0.1e18);
        _declineFails(CUST, id, n, 0.1e18, _e(JobVault.SuggestionNotLower.selector));
        _declineFails(CUST, id, n, 0.1e18 - 1, _e(JobVault.AdvanceTooSmall.selector));
        _declineFails(CUST, id, n, 1, _e(JobVault.AdvanceTooSmall.selector));
        vm.expectEmit(address(vault));
        emit JobVault.AdvanceDeclined(id, carol, n, 0.1e18, 0, bytes32(0));
        _decline(id, n, 0);
        _books();
    }

    function test_decline_worksPausedPastTheDeadlineAndRegistryDown_allAtOnce() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _start(id);
        uint8 n = _ask(id, 1.5e18);

        vm.warp(vault.jobDeadline(id) + 1 days);
        _pause(true);
        registry.setBroken(true);

        vm.expectEmit(address(vault));
        emit JobVault.AdvanceDeclined(id, carol, n, 1.5e18, 0.5e18, keccak256("too late"));
        vm.prank(CUST);
        vault.declineAdvance(id, n, 0.5e18, keccak256("too late"));
        (uint256 openAsk,,) = _advance(id);
        assertEq(openAsk, 0);

        // The decline's own checks still apply in that state.
        _declineFails(OP, id, n, 0, _e(JobVault.NotAuthorized.selector));
        _declineFails(CUST, id, n, 0, _e(JobVault.NoOpenAsk.selector));
        _declineFails(CUST, keccak256("no such job"), 1, 0, _e(JobVault.UnknownJob.selector));

        // The customer's timeout refund needs neither the registry nor an unpause.
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Settlement and credit
    // ─────────────────────────────────────────────────────────────────────

    function test_credit_oneBaseUnitEitherSideOfOneUSDT() public {
        // 1 USDT minus one unit, accepted: settled, not credited, and no RateChanged.
        bytes32 a = _funded(OP, CUST, 3e18);
        _release(a, _ask(a, 1.5e18), 1e18 - 1);
        _deliver(a);
        vm.recordLogs();
        _accept(a);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertLt(i, logs.length);
        assertFalse(abi.decode(logs[i].data, (bool)));
        assertEq(logs[i + 1].topics[0], JobVault.JobSettled.selector);
        assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.pairCredited(alice, carol), 0);
        assertEq(vault.creditsGranted(carol), 0);
        assertEq(vault.advanceRate(alice), 5000);
        assertEq(vault.idLimit(alice), 1.8e18);

        // 1 USDT plus one unit, accepted: credited, with RateChanged right after the record.
        bytes32 b = _funded(OP2, CUST, 3e18);
        _release(b, _ask(b, 1.5e18), 1e18 + 1);
        _deliver(b);
        vm.recordLogs();
        _accept(b);
        logs = vm.getRecordedLogs();
        i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertTrue(abi.decode(logs[i].data, (bool)));
        assertEq(logs[i + 1].topics[0], JobVault.RateChanged.selector);
        assertEq(logs[i + 1].topics[1], bytes32(bob));
        assertEq(abi.decode(logs[i + 1].data, (uint16)), 5500);
        assertEq(vault.acceptedJobs(bob), 1);
        assertEq(vault.creditsGranted(carol), 1);

        // The uncredited settlement did not use up the pair: alice and carol can still credit once.
        bytes32 c = _funded(OP, CUST, 3e18);
        _release(c, _ask(c, 1.5e18), 1e18);
        _deliver(c);
        _accept(c);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.pairCredited(alice, carol), 1);
        assertEq(vault.creditsGranted(carol), 2);
        _books();
    }

    function test_settleRuling_givesNoCredit_andLeavesThePairUnused() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _askRelease(id, 1.5e18);
        _deliver(id);
        vm.prank(CUST);
        vault.dispute(id);

        vm.recordLogs();
        vm.prank(SAFE);
        vault.resolveDispute(id, false);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 r = _find(logs, JobVault.DisputeResolved.selector);
        assertFalse(abi.decode(logs[r].data, (bool)));
        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertGt(i, r);
        assertFalse(abi.decode(logs[i].data, (bool)));
        assertEq(logs[i + 1].topics[0], JobVault.JobSettled.selector);
        (uint256 releasedEarly, uint256 operatorNet) = abi.decode(logs[i + 1].data, (uint256, uint256));
        assertEq(releasedEarly, 1.5e18);
        assertEq(operatorNet, 1.5e18);
        assertEq(logs[i + 2].topics[0], JobVault.SettlementRecorded.selector);
        assertFalse(abi.decode(logs[i + 2].data, (bool)));
        assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);

        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(vault.repaidJobs(alice), 1);
        assertEq(vault.settledJobs(alice), 1);
        assertEq(vault.acceptedJobs(alice), 0);
        assertEq(vault.pairCredited(alice, carol), 0);
        assertEq(vault.creditsGranted(carol), 0);
        assertEq(vault.advanceRate(alice), 5000);

        // The customer's own acceptance on the pair's next job is still credited.
        _cycle(OP, CUST, 3e18);
        assertEq(vault.acceptedJobs(alice), 1);
        assertEq(vault.creditsGranted(carol), 1);
        _books();
    }

    function test_maxCreditsGranted_stopsAFourthCredit_fromOneCustomer() public {
        assertEq(vault.MAX_CREDITS_GRANTED(), 3);
        _cycle(OP, CUST, 3e18);
        _cycle(OP2, CUST, 3e18);
        _cycle(OP3, CUST, 3e18);
        assertEq(vault.creditsGranted(carol), 3);

        // A fourth operator: explicit acceptance, R = 1.50, a fresh pair, but carol has no
        // credit left to grant.
        bytes32 id = _funded(OP4, CUST, 3e18);
        _askRelease(id, 1.5e18);
        _deliver(id);
        vm.recordLogs();
        _accept(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertEq(logs[i].topics[2], bytes32(hana));
        assertEq(logs[i].topics[3], bytes32(carol));
        assertFalse(abi.decode(logs[i].data, (bool)));
        assertEq(logs[i + 1].topics[0], JobVault.JobSettled.selector);
        assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);
        assertEq(vault.acceptedJobs(hana), 0);
        assertEq(vault.repaidJobs(hana), 1);
        assertEq(vault.pairCredited(hana, carol), 0);
        assertEq(vault.creditsGranted(carol), 3);
        assertEq(vault.advanceRate(hana), 5000);

        // The limit is carol's, not hana's: another customer can still credit hana.
        bytes32 id2 = _funded(OP4, CUST2, 3e18);
        _askRelease(id2, 1.5e18);
        _deliver(id2);
        vm.recordLogs();
        _accept(id2);
        logs = vm.getRecordedLogs();
        i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertTrue(abi.decode(logs[i].data, (bool)));
        assertEq(logs[i + 1].topics[0], JobVault.RateChanged.selector);
        assertEq(logs[i + 1].topics[1], bytes32(hana));
        assertEq(abi.decode(logs[i + 1].data, (uint16)), 5500);
        assertEq(vault.creditsGranted(dave), 1);
        assertEq(vault.acceptedJobs(hana), 1);

        // And the pair limit: hana and dave cannot credit twice, though dave has two left.
        bytes32 id3 = _funded(OP4, CUST2, 3e18);
        assertEq(_draw(id3), 1.65e18);
        _deliver(id3);
        vm.recordLogs();
        _accept(id3);
        logs = vm.getRecordedLogs();
        assertFalse(abi.decode(logs[_find(logs, JobVault.CreditRepaymentRecorded.selector)].data, (bool)));
        assertEq(vault.creditsGranted(dave), 1);
        assertEq(vault.acceptedJobs(hana), 1);
        assertEq(vault.pairCredited(hana, dave), 1);
        _books();
    }

    function test_rateChanged_sitsRightAfterCreditRepaymentRecorded_evenAtTheRateCap() public {
        vault.setHistory(alice, 7, 0, 0); // 5000 + 3500 = 8500 already; limit 5.30
        assertEq(vault.advanceRate(alice), 8500);
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 2.55e18);
        _deliver(id);

        vm.recordLogs();
        _accept(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertLt(i, logs.length);
        assertTrue(abi.decode(logs[i].data, (bool)));
        // Emitted on every credit, even when the rate stays at its cap, so a reader of
        // log_index + 1 always finds it.
        assertEq(logs[i + 1].emitter, address(vault));
        assertEq(logs[i + 1].topics[0], JobVault.RateChanged.selector);
        assertEq(logs[i + 1].topics[1], bytes32(alice));
        assertEq(abi.decode(logs[i + 1].data, (uint16)), 8500);
        assertEq(logs[i + 2].topics[0], JobVault.JobSettled.selector);
        assertEq(vault.acceptedJobs(alice), 8);
        assertEq(vault.idLimit(alice), 5.8e18);
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Refund and write-off
    // ─────────────────────────────────────────────────────────────────────

    function test_writeOff_oneUnitOverOneUSDT_isAPenalty_rateChangedAfterTheCustomerSideRecord() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _release(id, _ask(id, 1.5e18), 1e18 + 1);

        vm.recordLogs();
        vm.prank(OP);
        vault.refund(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 i = _find(logs, JobVault.AdvanceWrittenOff.selector);
        assertLt(i, logs.length);
        assertEq(logs[i].topics[1], id);
        assertEq(logs[i].topics[2], bytes32(alice));
        assertEq(logs[i].topics[3], bytes32(carol));
        (uint256 amount, bool penalty) = abi.decode(logs[i].data, (uint256, bool));
        assertEq(amount, 1e18 + 1);
        assertTrue(penalty);
        assertEq(logs[i + 1].topics[0], JobVault.CustomerSideWriteOffRecorded.selector);
        assertEq(logs[i + 1].topics[2], bytes32(carol));
        assertEq(abi.decode(logs[i + 1].data, (uint256)), 1e18 + 1);
        assertEq(logs[i + 2].topics[0], JobVault.RateChanged.selector);
        assertEq(abi.decode(logs[i + 2].data, (uint16)), 3500);
        // The single transfer comes after every event.
        assertEq(logs[i + 3].emitter, address(usdt));

        assertEq(usdt.balanceOf(CUST), 2e18 - 1);
        assertEq(usdt.balanceOf(OP), 1e18 + 1);
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.writtenOffPrincipal(alice), 1e18 + 1);
        assertEq(vault.idHeadroom(alice), 0.8e18 - 1);
        assertEq(vault.customerSideWriteOffPrincipal(carol), 1e18 + 1);
        _books();
    }

    function test_timeoutRefund_byTheSafe_onlyAfterTheDeadline_andNeverOnADelivery() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        _start(id);
        _askRelease(id, 1e18);

        // Before the deadline only the operator may refund.
        _refundFails(SAFE, id, _e(JobVault.NotAuthorized.selector));
        _refundFails(CUST, id, _e(JobVault.NotAuthorized.selector));

        vm.warp(vault.jobDeadline(id));
        vm.prank(SAFE);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 2e18);
        assertEq(usdt.balanceOf(OP), 1e18);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.customerSideWriteOffJobs(carol), 1);
        assertEq(vault.customerSideWriteOffPrincipal(carol), 1e18);

        // A delivered job is not timed out: neither the customer nor the Safe can refund it...
        bytes32 d = _funded(OP2, CUST2, 3e18);
        _askRelease(d, 1e18);
        _deliver(d);
        vm.warp(vault.jobDeadline(d));
        _refundFails(CUST2, d, _e(JobVault.InvalidStatus.selector));
        _refundFails(SAFE, d, _e(JobVault.InvalidStatus.selector));
        // ...so the review runs its course, and the silent customer's job is finalized.
        vm.warp(uint256(vault.deliveredAt(d)) + vault.REVIEW_PERIOD());
        vm.prank(OP2);
        vault.finalizeDelivery(d);
        assertEq(usdt.balanceOf(OP2), 3e18);
        assertEq(usdt.balanceOf(CUST2), 0);
        _books();
    }

    function test_delivery_statusCheckedBeforeTheDeadline() public {
        bytes32 id = _funded(OP, CUST, 3e18);
        vm.warp(vault.jobDeadline(id));
        bytes32 hash = keccak256("late");

        // The caller first, then the status: a job never started reports InvalidStatus.
        vm.prank(CUST);
        vm.expectRevert(_e(JobVault.NotAuthorized.selector));
        vault.submitDelivery(id, hash);
        vm.prank(OP);
        vm.expectRevert(_e(JobVault.InvalidStatus.selector));
        vault.submitDelivery(id, hash);

        // startWork has no deadline check, but the delivery stays closed.
        _start(id);
        vm.prank(OP);
        vm.expectRevert(_e(JobVault.JobDeadlinePassed.selector));
        vault.submitDelivery(id, hash);

        // The undelivered job can only be refunded.
        vm.prank(CUST);
        vault.refund(id);
        assertEq(usdt.balanceOf(CUST), 3e18);
        _books();
    }

    function test_tenCredits_thenPenalties_eachRateChangedCarriesTheNewRate() public {
        vault.setHistory(alice, 10, 0, 0); // 85%, limit 6.80
        address[4] memory custs = [CUST, CUST2, CUST3, CUST_X];
        uint256[4] memory caps = [uint256(2.55e18), 2.1e18, 1.65e18, 0.5e18];
        uint16[3] memory rates = [uint16(7000), 5500, 4000];

        for (uint256 k; k < 4; ++k) {
            bytes32 id = _funded(OP, custs[k], 3e18);
            assertEq(_draw(id), caps[k]);
            vm.recordLogs();
            vm.prank(OP);
            vault.refund(id);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            uint256 i = _find(logs, JobVault.AdvanceWrittenOff.selector);
            (uint256 amount, bool penalty) = abi.decode(logs[i].data, (uint256, bool));
            assertEq(amount, caps[k]);
            if (k < 3) {
                assertTrue(penalty);
                assertEq(logs[i + 2].topics[0], JobVault.RateChanged.selector);
                assertEq(abi.decode(logs[i + 2].data, (uint16)), rates[k]);
                assertEq(vault.advanceRate(alice), rates[k]);
            } else {
                // 0.50 is under 1 USDT: no penalty and no RateChanged, only headroom lost.
                assertFalse(penalty);
                assertEq(_find(logs, JobVault.RateChanged.selector), type(uint256).max);
            }
        }
        assertEq(vault.advanceRate(alice), 4000);
        assertEq(vault.penaltyJobs(alice), 3);
        assertEq(vault.writtenOffJobs(alice), 4);
        assertEq(vault.writtenOffPrincipal(alice), 6.8e18);
        assertEq(vault.idHeadroom(alice), 0);

        // The whole limit is lost for good: the next job's cap is 0 and no ask fits.
        bytes32 last = _funded(OP, CUST4, 3e18);
        JobVault.AdvanceQuote memory q = vault.releasable(last);
        _blockers(q, 7, 8);
        assertEq(q.cap, 0);
        _askFails(OP, last, 0.1e18, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0));
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // An unresolved dispute
    // ─────────────────────────────────────────────────────────────────────

    function test_unresolvedDispute_pastTheReviewPeriod_thenEachPermittedExit() public {
        bytes32 a = _disputed(_funded(OP, CUST, 3e18), 1e18);      // carol accepts after all
        bytes32 b = _disputed(_funded(OP2, CUST2, 3e18), 1e18);    // bob concedes a refund
        bytes32 c = _disputed(_funded(OP3, CUST3, 3e18), 0.6e18);  // the Safe refunds
        bytes32 d = _disputed(_claimed(OP4, CUST4, 3e18), 1e18);   // the Safe settles a claimed post

        // No adjudication deadline: a month past the review period and the deadline, nothing moved.
        uint256 review = vault.REVIEW_PERIOD();
        vm.warp(uint256(vault.deliveredAt(a)) + review + 30 days);
        assertEq(vault.totalEscrowed(), 8.4e18); // 2.00 + 2.00 + 2.40 + 2.00
        assertEq(vault.activeClaims(hana), 1);
        _books();

        // What is not permitted.
        vm.prank(OP);
        vm.expectRevert(_e(JobVault.AlreadyDisputed.selector));
        vault.finalizeDelivery(a);
        vm.prank(CUST);
        vm.expectRevert(_e(JobVault.AlreadyDisputed.selector));
        vault.dispute(a);
        _refundFails(CUST, a, _e(JobVault.InvalidStatus.selector)); // past the deadline, but delivered
        _refundFails(SAFE, a, _e(JobVault.InvalidStatus.selector));
        _refundFails(NOBODY, a, _e(JobVault.NotAuthorized.selector));
        vm.prank(CUST);
        vm.expectRevert(_e(JobVault.InvalidStatus.selector));
        vault.cancel(a);
        vm.prank(OP);
        vm.expectRevert(_e(JobVault.NotAuthorized.selector));
        vault.resolveDispute(a, false);
        _askFails(OP, a, 0.1e18, _e(JobVault.InvalidStatus.selector));
        _releaseFails(CUST, a, 1, 0.1e18, _e(JobVault.InvalidStatus.selector));
        // hana's claim is still held, so she cannot take another posted job.
        bytes32 e = _post(CUST, 3e18);
        vm.prank(OP4);
        vm.expectRevert(_e(JobVault.ClaimLimit.selector));
        vault.claimJob(e, TERMS);

        // Each permitted exit works paused and with the registry down.
        _pause(true);
        registry.setBroken(true);

        // 1. The customer accepts after all: a credited settlement.
        vm.recordLogs();
        _accept(a);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 i = _find(logs, JobVault.CreditRepaymentRecorded.selector);
        assertTrue(abi.decode(logs[i].data, (bool)));
        assertEq(logs[i + 1].topics[0], JobVault.RateChanged.selector);
        assertEq(abi.decode(logs[i + 1].data, (uint16)), 5500);
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(CUST), 0);

        // 2. The operator concedes a refund: R = 1.00 written off with a penalty.
        vm.prank(OP2);
        vault.refund(b);
        assertEq(usdt.balanceOf(CUST2), 2e18);
        assertEq(usdt.balanceOf(OP2), 1e18);
        assertEq(vault.penaltyJobs(bob), 1);
        assertEq(vault.advanceRate(bob), 3500);

        // 3. The Safe refunds: R = 0.60 written off, no penalty, headroom lost.
        vm.prank(SAFE);
        vault.resolveDispute(c, true);
        assertEq(usdt.balanceOf(CUST3), 2.4e18);
        assertEq(usdt.balanceOf(OP3), 0.6e18);
        assertEq(vault.writtenOffJobs(gus), 1);
        assertEq(vault.penaltyJobs(gus), 0);
        assertEq(vault.advanceRate(gus), 5000);
        assertEq(vault.idHeadroom(gus), 1.2e18);
        assertEq(vault.customerSideWriteOffJobs(erin), 1);
        assertEq(vault.customerSideWriteOffPrincipal(erin), 0.6e18);

        // 4. The Safe settles: no credit, and hana's claim is freed.
        vm.prank(SAFE);
        vault.resolveDispute(d, false);
        assertEq(usdt.balanceOf(OP4), 3e18);
        assertEq(usdt.balanceOf(CUST4), 0);
        assertEq(vault.acceptedJobs(hana), 0);
        assertEq(vault.repaidJobs(hana), 1);
        assertEq(vault.activeClaims(hana), 0);

        // Each exit is final, and the Safe received nothing.
        vm.prank(SAFE);
        vm.expectRevert(_e(JobVault.NotDisputed.selector));
        vault.resolveDispute(a, true);
        assertEq(usdt.balanceOf(SAFE), 0);
        assertEq(vault.totalOutstanding(), 0);
        assertEq(vault.totalEscrowed(), 3e18); // only the unclaimed post e
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Books with a direct transfer
    // ─────────────────────────────────────────────────────────────────────

    function test_directTransferToTheVault_isNeverPaidOut_andTotalEscrowedMatchesLiveJobs() public {
        // A stranger sends tokens straight to the vault.
        usdt.mint(NOBODY, 0.7e18);
        vm.prank(NOBODY);
        usdt.transfer(address(vault), 0.7e18);

        bytes32 a = _funded(OP, CUST, 3e18);
        _askRelease(a, 1e18);                      // live, 2.00 left in escrow
        bytes32 b = _funded(OP2, CUST2, 4e18);     // live, no release
        bytes32 c = _create(OP3, CUST3, 2e18, 2e18); // never funded
        bytes32 d = _post(CUST4, 5e18);            // posted, unclaimed
        bytes32[4] memory ids = [a, b, c, d];

        assertEq(vault.totalEscrowed(), 11e18);
        assertEq(vault.totalEscrowed(), _liveLiabilities(ids));
        assertGe(usdt.balanceOf(address(vault)), vault.totalEscrowed());
        assertEq(usdt.balanceOf(address(vault)), 11.7e18);
        // The extra tokens change no cap.
        assertEq(vault.releasable(b).cap, 1.8e18); // min(2.00, 1.80, 4.00)

        _deliver(a);
        _accept(a);
        vm.prank(OP2);
        vault.refund(b);
        vm.prank(CUST3);
        vault.cancel(c);
        vm.prank(CUST4);
        vault.cancelPosted(d);

        // Per job, what was paid out equals what was funded.
        assertEq(usdt.balanceOf(OP) + usdt.balanceOf(CUST), 3e18); // a: 1.00 early + 2.00 at settlement
        assertEq(usdt.balanceOf(OP), 3e18);
        assertEq(usdt.balanceOf(CUST2) + usdt.balanceOf(OP2), 4e18); // b: all back to the customer
        assertEq(usdt.balanceOf(CUST2), 4e18);
        assertEq(usdt.balanceOf(OP3) + usdt.balanceOf(CUST3), 0); // c funded nothing and paid nothing
        assertEq(usdt.balanceOf(CUST4), 5e18); // d: the post withdrawn

        assertEq(vault.totalEscrowed(), 0);
        assertEq(_liveLiabilities(ids), 0);
        // The direct transfer stays: no path pays it out.
        assertEq(usdt.balanceOf(address(vault)), 0.7e18);
        assertEq(usdt.balanceOf(NOBODY), 0);
    }

    // ─────────────────────────────────────────────────────────────────────
    // At most six negotiation transactions per job
    // ─────────────────────────────────────────────────────────────────────

    function test_atMostSixSuccessfulNegotiationTransactions_perJob() public {
        // Three asks and three declines.
        bytes32 a = _funded(OP, CUST, 3e18);
        vm.recordLogs();
        _ask(a, 1.5e18);
        _decline(a, 1, 1e18);
        _ask(a, 1e18);
        _decline(a, 2, 0.5e18);
        _ask(a, 0.5e18);
        _decline(a, 3, 0);
        _noMoveLeft(a, _e(JobVault.AskLimit.selector));
        assertEq(_negotiationMoves(vm.getRecordedLogs(), a), 6);

        // Three asks, two declines and the release.
        bytes32 b = _funded(OP2, CUST2, 3e18);
        vm.recordLogs();
        _ask(b, 1.5e18);
        _decline(b, 1, 0);
        _ask(b, 1.4e18);
        _decline(b, 2, 1.2e18);
        _ask(b, 1.2e18);
        _release(b, 3, 1.2e18);
        _noMoveLeft(b, _e(JobVault.DuplicateAdvance.selector));
        assertEq(_negotiationMoves(vm.getRecordedLogs(), b), 6);

        // Replacements spend asks without answers: three asks and the release make four.
        bytes32 c = _funded(OP3, CUST3, 3e18);
        vm.recordLogs();
        _ask(c, 1e18);
        _ask(c, 1.1e18);
        _ask(c, 1.2e18);
        _release(c, 3, 0.3e18);
        _noMoveLeft(c, _e(JobVault.DuplicateAdvance.selector));
        assertEq(_negotiationMoves(vm.getRecordedLogs(), c), 4);

        // Later in the job's life nothing reopens: still nothing at the last second.
        vm.warp(vault.jobDeadline(a) - 1);
        _noMoveLeft(a, _e(JobVault.AskLimit.selector));
        _books();
    }

    // ─────────────────────────────────────────────────────────────────────
    // releasable: each blocker code against the call it predicts
    // ─────────────────────────────────────────────────────────────────────

    function test_releasable_codes1and2_matchTheReverts() public {
        // Code 1: unknown job.
        bytes32 unknown = keccak256("no such job");
        JobVault.AdvanceQuote memory q = vault.releasable(unknown);
        _blockers(q, 1, 1);
        assertEq(q.cap, 0);
        assertEq(q.budget, 0);
        _askFails(OP, unknown, 0.1e18, _e(JobVault.UnknownJob.selector));
        _releaseFails(CUST, unknown, 1, 0.1e18, _e(JobVault.UnknownJob.selector));
        _declineFails(CUST, unknown, 1, 0, _e(JobVault.UnknownJob.selector));

        // Code 2 for every status outside the asking window.
        bytes32 created = _create(OP, CUST, 3e18, 3e18);
        _notLive(created, OP, CUST, _e(JobVault.InvalidStatus.selector));
        _declineFails(CUST, created, 0, 0, _e(JobVault.InvalidStatus.selector));

        // Posted and unclaimed: there is no operator yet, so the ask fails on the caller.
        bytes32 posted = _post(CUST2, 3e18);
        _notLive(posted, OP, CUST2, _e(JobVault.NotAuthorized.selector));

        // Delivered: the open ask lapses; its storage stays as it was.
        bytes32 delivered = _funded(OP2, CUST3, 3e18);
        _ask(delivered, 1e18);
        _deliver(delivered);
        q = _notLive(delivered, OP2, CUST3, _e(JobVault.InvalidStatus.selector));
        assertEq(q.asks, 1);
        assertEq(q.openAsk, 1e18);
        _declineFails(CUST3, delivered, 1, 0, _e(JobVault.InvalidStatus.selector));
        _releaseFails(CUST3, delivered, 1, 1e18, _e(JobVault.InvalidStatus.selector));

        // Accepted: still the lapsed ask in storage, and nothing can answer it.
        _accept(delivered);
        q = _notLive(delivered, OP2, CUST3, _e(JobVault.InvalidStatus.selector));
        assertEq(q.openAsk, 1e18);
        _declineFails(CUST3, delivered, 1, 0, _e(JobVault.InvalidStatus.selector));

        // Refunded.
        bytes32 refunded = _funded(OP3, CUST4, 3e18);
        uint256 r = _draw(refunded);
        vm.prank(OP3);
        vault.refund(refunded);
        q = _notLive(refunded, OP3, CUST4, _e(JobVault.InvalidStatus.selector));
        assertEq(q.released, r);

        // Cancelled, and a withdrawn post.
        vm.prank(CUST);
        vault.cancel(created);
        _notLive(created, OP, CUST, _e(JobVault.InvalidStatus.selector));
        vm.prank(CUST2);
        vault.cancelPosted(posted);
        _notLive(posted, OP, CUST2, _e(JobVault.NotAuthorized.selector));
        _books();
    }

    function test_releasable_codes3and4_matchTheReverts() public {
        bytes32 a = _funded(OP, CUST, 3e18);
        uint8 n = _ask(a, 1e18);
        bytes32 b = _funded(OP2, CUST2, 3e18);
        uint256 p = _draw(b);
        uint64 deadline = vault.jobDeadline(a);
        assertEq(vault.jobDeadline(b), deadline);

        // Code 4: the release was the job's last move.
        JobVault.AdvanceQuote memory q = vault.releasable(b);
        _blockers(q, 4, 4);
        assertEq(q.released, p);
        assertEq(q.cap, 0.3e18); // bob's headroom after the release
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);
        _askFails(OP2, b, 0.1e18, _e(JobVault.DuplicateAdvance.selector));
        _releaseFails(CUST2, b, 1, 0.1e18, _e(JobVault.NoOpenAsk.selector));
        _declineFails(CUST2, b, 1, 0, _e(JobVault.NoOpenAsk.selector));

        vm.warp(deadline - 1);
        _blockers(vault.releasable(a), 0, 0);

        // Code 3 from the deadline, with the cap terms still filled in.
        vm.warp(deadline);
        q = vault.releasable(a);
        _blockers(q, 3, 3);
        assertEq(q.cap, 1.5e18);
        assertEq(q.byRate, 1.5e18);
        assertEq(q.headroom, 1.8e18);
        assertEq(q.budget, 3e18);
        assertEq(q.rateBps, 5000);
        assertEq(q.openAsk, 1e18);
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);
        _askFails(OP, a, 0.1e18, _e(JobVault.JobDeadlinePassed.selector));
        _releaseFails(CUST, a, n, 1e18, _e(JobVault.JobDeadlinePassed.selector));

        // Code 3 comes before code 4, as the deadline comes before DuplicateAdvance.
        _blockers(vault.releasable(b), 3, 3);
        _askFails(OP2, b, 0.1e18, _e(JobVault.JobDeadlinePassed.selector));

        // The lapsed ask can still be declined.
        _decline(a, n, 0);
        q = vault.releasable(a);
        _blockers(q, 3, 3);
        assertEq(q.openAsk, 0);
        _books();
    }

    function test_releasable_codes5and6_matchTheReverts() public {
        // Code 5 with a release possible: ask #3 open.
        bytes32 id = _funded(OP, CUST, 3e18);
        _ask(id, 1e18);
        _ask(id, 1.1e18);
        uint8 n = _ask(id, 1.2e18);
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        _blockers(q, 5, 0);
        _askFails(OP, id, 0.1e18, _e(JobVault.AskLimit.selector));
        // The quoted range is exactly what the release accepts; here the ask bounds it.
        _releaseFails(CUST, id, n, q.minRelease - 1, abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, q.minRelease));
        _releaseFails(CUST, id, n, q.maxRelease + 1, _e(JobVault.AboveAsk.selector));

        // Code 6: paused. Both sides blocked; the cap terms stay filled in.
        bytes32 id2 = _funded(OP2, CUST2, 3e18);
        uint8 n2 = _ask(id2, 1e18);
        vault.setHistory(erin, 0, 0, 1.75e18);
        bytes32 low = _funded(CUST3, CUST4, 3e18); // erin operates; her cap is 0.05
        _pause(true);

        JobVault.AdvanceQuote memory q2 = vault.releasable(id2);
        _blockers(q2, 6, 6);
        assertEq(q2.cap, 1.5e18);
        assertEq(q2.openAsk, 1e18);
        assertEq(q2.minRelease, 0);
        assertEq(q2.maxRelease, 0);
        _askFails(OP2, id2, 0.1e18, _e(JobVault.EnforcedPause.selector));
        _releaseFails(CUST2, id2, n2, 1e18, _e(JobVault.EnforcedPause.selector));
        // The pause outranks a cap under the minimum (code 7).
        q2 = vault.releasable(low);
        _blockers(q2, 6, 6);
        assertEq(q2.cap, 0.05e18);
        _askFails(CUST3, low, 0.1e18, _e(JobVault.EnforcedPause.selector));

        _pause(false);
        _blockers(vault.releasable(low), 7, 8);
        _blockers(vault.releasable(id2), 0, 0);
        _release(id, n, q.minRelease);
        _blockers(vault.releasable(id), 4, 4);
        assertEq(usdt.balanceOf(OP), 0.3e18);
        _books();
    }

    function test_releasable_codes7to9_thenBackToZero_matchTheReverts() public {
        // alice: an ask of 0.40 open on a; releases on b and c leave 0.05 of her 1.80.
        bytes32 a = _funded(OP, CUST, 3e18);
        uint8 n = _ask(a, 0.4e18);
        bytes32 b = _funded(OP, CUST2, 3e18);
        _askRelease(b, 1.5e18);
        bytes32 c = _funded(OP, CUST3, 3e18);
        _askRelease(c, 0.25e18);
        assertEq(vault.idHeadroom(alice), 0.05e18);

        // Codes 7 and 9 together: no new ask fits, and the open one cannot be released even
        // at its minimum.
        JobVault.AdvanceQuote memory q = vault.releasable(a);
        _blockers(q, 7, 9);
        assertEq(q.cap, 0.05e18);
        assertEq(q.openAsk, 0.4e18);
        assertEq(q.minRelease, 0);
        assertEq(q.maxRelease, 0);
        _askFails(OP, a, 0.1e18, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.05e18));
        _releaseFails(CUST, a, n, 0.1e18, abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, 0.05e18));
        _releaseFails(CUST, a, n, 0.05e18, abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, 0.1e18));

        // Codes 7 and 8: a job with no ask open.
        bytes32 d = _funded(OP, CUST4, 3e18);
        _blockers(vault.releasable(d), 7, 8);
        _releaseFails(CUST4, d, 0, 0.1e18, _e(JobVault.NoOpenAsk.selector));
        _releaseFails(CUST4, d, 1, 0.1e18, _e(JobVault.NoOpenAsk.selector));

        // Settling b frees its 1.50 and credits alice (55%, limit 2.30): both sides clear.
        _deliver(b);
        _accept(b);
        q = vault.releasable(a);
        _blockers(q, 0, 0);
        assertEq(q.cap, 1.65e18); // min(1.65, 2.30 - 0.25, 3.00)
        assertEq(q.minRelease, 0.1e18);
        assertEq(q.maxRelease, 0.4e18);
        _release(a, n, q.maxRelease);
        _blockers(vault.releasable(d), 0, 8);
        assertEq(usdt.balanceOf(OP), 1.5e18 + 0.25e18 + 1.5e18 + 0.4e18);
        _books();
    }
}
