// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";

/// Fuzzes the credit math against a separate reference implementation, written with signed
/// arithmetic straight from the formulas in the spec (section 7 with amendment A4), so a shared
/// bug in the contract's saturating unsigned version would show up as a mismatch.
///
///   rate(id)  = max(3000, min(8500, 5000 + 500 x credited) - 1500 x penalties)
///   limit(id) = min(1.8 + 0.5 x credited, 10) USDT
///   cap(job)  = min(floor(P x rate / 10000), limit - outstanding - lost (floored at 0), budget)
///   release   = from max(0.10, ceil(ask / 4)) up to the ask, and at most the cap at that block
contract UnderwritingFuzzTest is Base {
    uint256 constant MIN_ADVANCE = 0.1e18;

    // Widen the job cap to the bytecode ceiling so the fuzz covers the whole range.
    function _maxJob() internal pure override returns (uint256) { return 20e18; }

    // ── Reference model ──

    function _refRate(uint256 credited, uint256 penalties) internal pure returns (uint256) {
        int256 grown = 5000 + 500 * int256(credited);
        if (grown > 8500) grown = 8500; // growth is capped before penalties come off
        int256 r = grown - 1500 * int256(penalties);
        if (r < 3000) r = 3000;
        return uint256(r);
    }

    function _refLimit(uint256 credited) internal pure returns (uint256) {
        uint256 l = 1.8e18 + 0.5e18 * credited;
        return l < 10e18 ? l : 10e18;
    }

    function _refHeadroom(uint256 credited, uint256 used) internal pure returns (uint256) {
        int256 h = int256(_refLimit(credited)) - int256(used);
        return h > 0 ? uint256(h) : 0;
    }

    function _min(uint256 x, uint256 y) internal pure returns (uint256) {
        return x < y ? x : y;
    }

    /// `used` is the ID's outstanding releases plus its lifetime written-off releases.
    function _refCap(uint256 price, uint256 budget, uint256 credited, uint256 penalties, uint256 used)
        internal
        pure
        returns (uint256 cap, uint256 rate)
    {
        rate = _refRate(credited, penalties);
        cap = _min(_min((price * rate) / 10_000, _refHeadroom(credited, used)), budget);
    }

    function _refMinRelease(uint256 ask) internal pure returns (uint256 m) {
        m = ask / 4;
        if (m * 4 != ask) m += 1; // 25%, rounded up
        if (m < MIN_ADVANCE) m = MIN_ADVANCE;
    }

    // ── Rate, limit and headroom ──

    function testFuzz_rateAndLimit_matchReference(uint32 a, uint32 w, uint32 p) public {
        uint256 id = _id("alice");
        vault.setHistory(id, a, w, p, 0);
        uint16 rate = vault.advanceRate(id);
        assertEq(rate, _refRate(a, p));
        assertEq(vault.idLimit(id), _refLimit(a));
        assertGe(rate, 3000);
        assertLe(rate, 8500);
        assertLe(vault.idLimit(id), 10e18);
        assertEq(vault.creditOf(OP).writeOffs, w);
        assertEq(vault.creditOf(OP).creditedRepayments, a);

        // The write-off count alone never moves the rate: only penalties do.
        vault.setHistory(id, a, 0, p, 0);
        assertEq(vault.advanceRate(id), rate);

        // One more penalty always bites while the rate is above the floor.
        if (p < type(uint32).max) {
            vault.setHistory(id, a, w, p + 1, 0);
            if (rate > 3000) assertLt(vault.advanceRate(id), rate);
            else assertEq(vault.advanceRate(id), 3000);
        }
    }

    function testFuzz_headroom_matchesReference(uint32 a, uint256 lost) public {
        lost = bound(lost, 0, 1_000e18);
        uint256 id = _id("alice");
        vault.setHistory(id, a, 0, lost);
        uint256 limit = _refLimit(a);
        assertEq(vault.idHeadroom(id), limit > lost ? limit - lost : 0);
    }

    /// Ten credits then one penalty: min(8500, 10000) - 1500 = 7000, not 8500.
    function test_reference_tenCreditsThenOnePenalty_is70Percent() public {
        assertEq(_refRate(10, 1), 7000);
        uint256 alice = _id("alice");
        vault.setHistory(alice, 10, 0, 0);
        bytes32 id = _funded(OP, CUST, 3e18);
        assertEq(_draw(id), 2.55e18); // min(85% of 3.00, 6.80, 3.00)
        vm.prank(OP);
        vault.refund(id);
        assertEq(vault.penaltyJobs(alice), 1);
        assertEq(vault.advanceRate(alice), 7000);
        assertEq(vault.advanceRate(alice), _refRate(10, 1));
        assertEq(usdt.balanceOf(CUST), 0.45e18);
    }

    // ── The cap on one job, and the full release of it ──

    struct Case {
        uint256 c;
        uint256 budget;
        uint32 a;
        uint32 p;
        uint256 lost;
    }

    function testFuzz_release_matchesCapReference(uint256 c, uint256 budget, uint32 a, uint32 p, uint256 lost)
        public
    {
        Case memory k;
        k.c = bound(c, 2e18, 20e18);
        k.budget = bound(budget, 0, k.c);
        k.a = uint32(bound(a, 0, 40));
        k.p = uint32(bound(p, 0, 12));
        k.lost = bound(lost, 0, 12e18);
        _runCase(k);
    }

    function _runCase(Case memory k) internal {
        uint256 alice = _id("alice");
        vault.setHistory(alice, k.a, k.p, k.lost); // setHistory counts each write-off as a penalty too

        bytes32 id = _create(OP, CUST, k.c, k.budget);
        _fund(id);

        (uint256 cap, uint256 rate) = _refCap(k.c, k.budget, k.a, k.p, k.lost);
        {
            JobVault.AdvanceQuote memory q = vault.releasable(id);
            assertEq(q.cap, cap, "cap");
            assertEq(q.rateBps, rate, "rate");
            assertEq(q.byRate, (k.c * rate) / 10_000, "byRate");
            assertEq(q.headroom, _refHeadroom(k.a, k.lost), "headroom");
            assertEq(q.budget, k.budget, "budget");
            assertEq(q.askBlocker, cap < MIN_ADVANCE ? 7 : 0, "askBlocker");
        }

        if (cap < MIN_ADVANCE) {
            vm.prank(OP);
            vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, cap));
            vault.requestAdvance(id, MIN_ADVANCE, bytes32(0));
            return;
        }

        uint256 before = usdt.balanceOf(OP);
        assertEq(_draw(id), cap, "released");
        assertEq(usdt.balanceOf(OP) - before, cap, "operator received the release");

        // What leaves escrow early is within every bound.
        assertLe(cap, (k.c * 8500) / 10_000, "R <= 85% of P");
        assertLt(cap, k.c, "R < P");
        assertLe(cap, k.budget, "R <= budget");
        assertLe(cap + k.lost, _refLimit(k.a), "R within the ID's limit");
        assertEq(vault.totalEscrowed(), k.c - cap);
        assertEq(usdt.balanceOf(address(vault)), k.c - cap);

        // And the settlement pays out exactly the rest: the operator ends with the whole price.
        _deliver(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP) - before, k.c, "operator ends with the price");
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalOutstanding(), 0);
        // Credited only for a release of at least 1 USDT (fresh pair, fresh customer).
        assertEq(vault.acceptedJobs(alice), uint256(k.a) + (cap >= 1e18 ? 1 : 0));
    }

    // ── Any ask and any release: never above the cap at the block of the release ──

    struct Attempt {
        uint32 a;
        uint32 w;
        uint256 lost;
        uint256 c;
        uint256 budget;
        uint256 ask;
        uint256 release;
        uint256 other; // released to the same operator on another job between the ask and the release
    }

    function testFuzz_release_neverExceedsCap(
        uint32 accepted,
        uint32 writeOffs,
        uint256 lost,
        uint256 price,
        uint256 budget,
        uint256 ask,
        uint256 release,
        uint256 otherRelease
    ) public {
        Attempt memory t;
        t.a = uint32(bound(accepted, 0, 40));
        t.w = uint32(bound(writeOffs, 0, 12));
        // Mostly below the limit, so that most cases leave some headroom to release from.
        t.lost = bound(lost, 0, _refLimit(t.a) + 1e18);
        t.c = bound(price, 2e18, 20e18);
        t.budget = bound(budget, 0, t.c);
        t.ask = ask;         // bounded around the cap in _attempt
        t.release = release; // bounded around the ask in _attempt
        t.other = bound(otherRelease, 0, 10e18);
        _attempt(t);
    }

    function _attempt(Attempt memory t) internal {
        uint256 alice = _id("alice");
        vault.setHistory(alice, t.a, t.w, t.lost); // setHistory counts each write-off as a penalty too

        bytes32 id = _create(OP, CUST, t.c, t.budget);
        _fund(id);

        // The ask: at least MIN_ADVANCE, at most the cap now. Drawn from 0 to twice the cap
        // (plus a margin), so asks below the minimum, within the cap and above it all occur.
        (uint256 capAtAsk,) = _refCap(t.c, t.budget, t.a, t.w, t.lost);
        t.ask = bound(t.ask, 0, 2 * capAtAsk + 2 * MIN_ADVANCE);
        t.release = bound(t.release, 0, t.ask + t.ask / 2);
        vm.prank(OP);
        if (t.ask < MIN_ADVANCE) {
            vm.expectRevert(JobVault.AdvanceTooSmall.selector);
            vault.requestAdvance(id, t.ask, bytes32(0));
            return;
        }
        if (t.ask > capAtAsk) {
            vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, capAtAsk));
            vault.requestAdvance(id, t.ask, bytes32(0));
            return;
        }
        uint8 n = vault.requestAdvance(id, t.ask, bytes32(0));
        assertEq(n, 1);

        // Optionally, a release to the same operator on another job, which shares its headroom
        // and so can lower this job's cap after the ask.
        uint256 outstanding = _otherRelease(t.other);

        (uint256 capNow,) = _refCap(t.c, t.budget, t.a, t.w, t.lost + outstanding);
        uint256 minRelease = _refMinRelease(t.ask);
        {
            JobVault.AdvanceQuote memory q = vault.releasable(id);
            assertEq(q.cap, capNow, "cap at the release");
            uint256 maxRelease = _min(t.ask, capNow);
            if (maxRelease < minRelease) {
                assertEq(q.releaseBlocker, 9, "releaseBlocker 9");
                assertEq(q.maxRelease, 0);
            } else {
                assertEq(q.releaseBlocker, 0, "releaseBlocker 0");
                assertEq(q.minRelease, minRelease, "minRelease");
                assertEq(q.maxRelease, maxRelease, "maxRelease");
            }
        }

        bool ok = t.release <= t.ask && t.release >= minRelease && t.release <= capNow;
        vm.prank(CUST);
        if (t.release > t.ask) {
            vm.expectRevert(JobVault.AboveAsk.selector);
        } else if (t.release < minRelease) {
            vm.expectRevert(abi.encodeWithSelector(JobVault.ReleaseTooSmall.selector, minRelease));
        } else if (t.release > capNow) {
            vm.expectRevert(abi.encodeWithSelector(JobVault.OverAdvanceCap.selector, capNow));
        }
        vault.releaseAdvance(id, n, t.release, bytes32(0));

        (, uint128 released,) = vault.advances(id);
        if (!ok) {
            assertEq(released, 0, "nothing released");
            assertEq(usdt.balanceOf(OP), outstanding);
            assertEq(vault.totalEscrowed(), usdt.balanceOf(address(vault)));
            return;
        }

        assertEq(released, t.release);
        assertLe(t.release, capNow, "R <= cap at the release");
        assertLe(t.release, capAtAsk, "R <= cap at the ask");
        assertLe(t.release, t.ask, "R <= ask");
        assertLe(t.release, t.budget, "R <= budget");
        assertLe(t.release, (t.c * 8500) / 10_000, "R <= 85% of P");
        assertLe(
            vault.idOutstanding(alice) + vault.writtenOffPrincipal(alice), vault.idLimit(alice), "ID within its limit"
        );
        assertEq(vault.idOutstanding(alice), outstanding + t.release);
        assertEq(usdt.balanceOf(OP), outstanding + t.release);
        assertEq(vault.totalEscrowed(), usdt.balanceOf(address(vault)));
        assertEq(vault.releasable(id).askBlocker, 4);
    }

    /// Releases up to `amount` to alice on a separate 20.00 job for another customer; returns
    /// what was released (0 when below the minimum or when no headroom is left).
    function _otherRelease(uint256 amount) internal returns (uint256 r) {
        if (amount < MIN_ADVANCE) return 0;
        bytes32 other = _funded(OP, CUST2, 20e18);
        uint256 cap = vault.releasable(other).cap;
        r = _min(amount, cap);
        if (r < MIN_ADVANCE) return 0;
        vm.prank(OP);
        uint8 n = vault.requestAdvance(other, r, bytes32(0));
        vm.prank(CUST2);
        vault.releaseAdvance(other, n, r, bytes32(0));
    }

    // ── Refund after a release ──

    /// A refunded job returns exactly the price minus the release to the customer; the release
    /// is written off against the operator's Agent ID, as a penalty only from 1 USDT.
    function testFuzz_refund_customerGetsPriceMinusReleased(uint256 c, uint256 budget) public {
        c = bound(c, 2e18, 20e18);
        budget = bound(budget, 0.1e18, c);
        uint256 alice = _id("alice");

        bytes32 id = _create(OP, CUST, c, budget);
        _fund(id);
        uint256 p = _draw(id);
        vm.prank(OP);
        vault.refund(id);

        assertEq(usdt.balanceOf(CUST), c - p);
        assertEq(usdt.balanceOf(OP), p);
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(vault.totalEscrowed(), 0);
        assertEq(vault.totalWrittenOff(), p);
        assertEq(vault.writtenOffJobs(alice), 1);
        assertEq(vault.writtenOffPrincipal(alice), p);
        assertEq(vault.penaltyJobs(alice), p >= 1e18 ? 1 : 0);
        assertEq(vault.advanceRate(alice), _refRate(0, p >= 1e18 ? 1 : 0));
        assertEq(vault.idHeadroom(alice), 1.8e18 - p);
        assertEq(vault.customerSideWriteOffPrincipal(_id("carol")), p);
    }
}
