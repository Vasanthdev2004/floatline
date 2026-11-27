// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Base} from "./Base.t.sol";
import {FloatPool} from "../src/FloatPool.sol";

/// Fuzzes the underwriting math against a separate reference implementation, written with
/// signed arithmetic straight from the formulas in the requirements, so a shared bug in the
/// contract's saturating unsigned version would show up as a mismatch.
contract UnderwritingFuzzTest is Base {
    // Widen the admin caps to the bytecode ceilings so the fuzz covers the whole range.
    function _maxAdvance() internal pure override returns (uint256) { return 10e18; }
    function _maxJob() internal pure override returns (uint256) { return 20e18; }

    function _refRate(uint256 a, uint256 w) internal pure returns (uint256) {
        int256 r = 5000 + 500 * int256(a) - 1500 * int256(w);
        if (r < 3000) r = 3000;
        if (r > 8500) r = 8500;
        return uint256(r);
    }

    function _refLimit(uint256 a) internal pure returns (uint256) {
        uint256 l = 1.8e18 + 0.5e18 * a;
        return l < 10e18 ? l : 10e18;
    }

    function _min(uint256 x, uint256 y) internal pure returns (uint256) {
        return x < y ? x : y;
    }

    function _refAdvance(uint256 c, uint256 budget, uint256 a, uint256 w, uint256 lost, uint256 maxAdv)
        internal
        pure
        returns (uint256 p, uint256 fee, uint256 rate)
    {
        rate = _refRate(a, w);
        uint256 limit = _refLimit(a);
        uint256 headroom = limit > lost ? limit - lost : 0;
        p = _min(_min((c * rate) / 10_000, headroom), _min(maxAdv, budget));
        fee = (p * 200) / 10_000;
    }

    function testFuzz_rateAndLimit_matchReference(uint32 a, uint32 w) public {
        uint256 id = _id("alice");
        pool.setHistory(id, a, w, 0);
        assertEq(pool.advanceRate(id), _refRate(a, w));
        assertEq(pool.idLimit(id), _refLimit(a));
        assertGe(pool.advanceRate(id), 3000);
        assertLe(pool.advanceRate(id), 8500);
        assertLe(pool.idLimit(id), 10e18);
    }

    function testFuzz_headroom_matchesReference(uint32 a, uint256 lost) public {
        lost = bound(lost, 0, 1_000e18);
        uint256 id = _id("alice");
        pool.setHistory(id, a, 0, lost);
        uint256 limit = _refLimit(a);
        assertEq(pool.idHeadroom(id), limit > lost ? limit - lost : 0);
    }

    struct Case {
        uint256 c;
        uint256 budget;
        uint32 a;
        uint32 w;
        uint256 lost;
        uint256 maxAdv;
    }

    function testFuzz_advance_matchesReference_andNeverExceedsEscrow(
        uint256 c,
        uint256 budget,
        uint32 a,
        uint32 w,
        uint256 lost,
        uint256 maxAdv
    ) public {
        Case memory k;
        k.c = bound(c, 2e18, 20e18);
        k.budget = bound(budget, 0, k.c);
        k.a = uint32(bound(a, 0, 40));
        k.w = uint32(bound(w, 0, 12));
        k.lost = bound(lost, 0, 12e18);
        k.maxAdv = bound(maxAdv, 0.1e18, 10e18);
        _runCase(k);
    }

    function _runCase(Case memory k) internal {
        vm.prank(SAFE);
        pool.setCaps(MAX_EXPOSURE, k.maxAdv); // lowering (or equal): immediate
        pool.setHistory(_id("alice"), k.a, k.w, k.lost);

        bytes32 id = _create(OP, CUST, k.c, k.budget);
        _fund(id);

        (uint256 p, uint256 fee, uint256 rate) = _refAdvance(k.c, k.budget, k.a, k.w, k.lost, k.maxAdv);

        if (p < 0.1e18) {
            vm.expectRevert(FloatPool.AdvanceTooSmall.selector);
            pool.quoteAdvance(id);
            vm.prank(OP);
            vm.expectRevert(FloatPool.AdvanceTooSmall.selector);
            pool.requestAdvance(id);
            return;
        }

        {
            (uint256 qp, uint256 qf, uint16 qr) = pool.quoteAdvance(id);
            assertEq(qp, p, "quote principal");
            assertEq(qf, fee, "quote fee");
            assertEq(qr, rate, "quote rate");
        }

        uint256 before = usdt.balanceOf(OP);
        vm.prank(OP);
        assertEq(pool.requestAdvance(id), p, "drawn principal");
        assertEq(usdt.balanceOf(OP) - before, p, "operator received principal");

        // Solvency: what the job owes back always fits inside its escrow.
        assertLe(p + fee, k.c, "P + fee <= C");
        assertLe(p, k.budget, "P <= budget");
        assertLe(p, k.maxAdv, "P <= maxAdvance");
        assertLe(p + k.lost, _refLimit(k.a), "P within lifetime limit");

        // And the settlement pays out exactly.
        _deliver(id);
        _accept(id);
        assertEq(usdt.balanceOf(OP) - before, k.c - fee, "operator ends with price minus fee");
        assertEq(usdt.balanceOf(address(vault)), 0);
        assertEq(pool.totalOutstanding(), 0);
    }

    /// A refunded job costs the pool exactly the principal and the customer nothing.
    function testFuzz_refund_customerWhole_poolLosesPrincipal(uint256 c, uint256 budget) public {
        c = bound(c, 2e18, 20e18);
        budget = bound(budget, 0.1e18, c);

        bytes32 id = _create(OP, CUST, c, budget);
        _fund(id);
        uint256 assetsBefore = pool.totalAssets();
        uint256 p = _draw(id);
        vm.prank(OP);
        vault.refund(id);

        assertEq(usdt.balanceOf(CUST), c);
        assertEq(pool.totalAssets(), assetsBefore - p);
        assertEq(pool.totalWrittenOff(), p);
        assertEq(pool.writtenOffPrincipal(_id("alice")), p);
        assertEq(pool.idHeadroom(_id("alice")), 1.8e18 - p);
    }
}
