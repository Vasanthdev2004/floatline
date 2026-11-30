// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// Stateful invariant fuzzing of JobVault + FloatPool together.
//
// A handler drives the team depositor, three Agent ID operators, one wallet with no Agent ID,
// two eligible customers and one non-eligible customer through deposits, withdrawals and every
// job ending: accept, finalize after the review period, dispute and resolve, voluntary and
// timeout refunds. It also flips identities in the registry and takes exits while both
// contracts are paused and the registry is down. Every call is wrapped in
// try/catch, so reverts are expected; the invariants are what must hold afterwards.

import {Test, console2} from "forge-std/Test.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";

contract Handler is Test {
    JobVault public vault;
    FloatPool public pool;
    MockUSDT public usdt;
    MockRegistry public registry;

    address public constant ADMIN = address(0x5AFE);
    address[3] public lps = [address(0x1D1), address(0x1D2), address(0x1D3)];
    address[3] public ops = [address(0x0901), address(0x0902), address(0x0903)];
    address public constant NO_ID = address(0xBAD);
    // custs[0], custs[1] eligible; custs[2] holds an Agent ID but was never made eligible
    address[3] public custs = [address(0xC01), address(0xC02), address(0xC03)];
    string[3] internal opHandles = ["op-a", "op-b", "op-c"];

    bytes32[] public jobIds;
    uint256 public nonce;
    uint256 public ghostMinted;
    uint256 public ghostNoIdJobs;
    uint256 public ghostNoIdAdvances;
    uint256 public ghostIneligibleAdvances;
    uint256 public nStressed;
    uint256 public nAdv; uint256 public nAcc; uint256 public nRef; uint256 public nWd; uint256 public nDep; uint256 public nFund;
    uint256 public nPost; uint256 public nClaim; uint256 public nCancelPosted;

    constructor(JobVault v, FloatPool p, MockUSDT u, MockRegistry r) {
        vault = v; pool = p; usdt = u; registry = r;
        for (uint256 i; i < 3; i++) {
            vm.prank(lps[i]); usdt.approve(address(pool), type(uint256).max);
            vm.prank(custs[i]); usdt.approve(address(vault), type(uint256).max);
        }
    }

    function _mint(address to, uint256 amt) internal { usdt.mint(to, amt); ghostMinted += amt; }

    function deposit(uint256 who, uint256 amt) external {
        address lp = lps[who % 3];
        amt = bound(amt, 1, 60e18);
        _mint(lp, amt);
        vm.prank(lp);
        try pool.deposit(amt, lp) { nDep++; } catch {}
    }

    function withdraw(uint256 who, uint256 amt) external {
        address lp = lps[who % 3];
        amt = bound(amt, 1, 20e18);
        vm.prank(lp);
        try pool.withdraw(amt, lp, lp) { nWd++; } catch {}
    }

    function createAndFund(uint256 o, uint256 c, uint256 pay, uint256 budget, uint256 dl) external {
        address op = o % 7 == 0 ? NO_ID : ops[o % 3];
        address cu = custs[c % 3];
        pay = bound(pay, 1e18, 6e18);
        budget = bound(budget, 0, pay);
        uint64 deadline = uint64(block.timestamp + bound(dl, 30 minutes, 8 days));
        vm.prank(op);
        try vault.createJob(bytes32(nonce++), cu, op, pay, budget, keccak256("t"), deadline) returns (bytes32 id) {
            if (op == NO_ID) ghostNoIdJobs++;
            jobIds.push(id);
            _mint(cu, pay);
            vm.prank(cu);
            try vault.fund(id) { nFund++; } catch {}
        } catch {}
    }

    /// A customer posts a funded job for anyone to claim.
    function postJobFor(uint256 c, uint256 pay, uint256 budget, uint256 dl) external {
        address cu = custs[c % 3];
        pay = bound(pay, 1e18, 6e18);
        budget = bound(budget, 0, pay);
        uint64 deadline = uint64(block.timestamp + bound(dl, 30 minutes, 8 days));
        _mint(cu, pay);
        vm.prank(cu);
        try vault.postJob(bytes32(nonce++), pay, budget, keccak256("t"), deadline) returns (bytes32 id) {
            jobIds.push(id);
            nPost++;
        } catch {}
    }

    /// Someone claims a job: an operator, the job's own customer, or a wallet with no Agent ID.
    function claim(uint256 i, uint256 o) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu,,,) = vault.jobParties(id);
        address caller = o % 7 == 0 ? NO_ID : (o % 7 == 1 ? cu : ops[o % 3]);
        vm.prank(caller);
        try vault.claimJob(id, keccak256("t")) {
            nClaim++;
            if (caller == NO_ID) ghostNoIdJobs++;
        } catch {}
    }

    /// The customer (or the admin, after the deadline) withdraws an unclaimed job.
    function cancelPosted(uint256 i, bool asAdmin) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu,,,) = vault.jobParties(id);
        vm.prank(asAdmin ? ADMIN : cu);
        try vault.cancelPosted(id) { nCancelPosted++; } catch {}
    }

    function _job(uint256 i) internal view returns (bytes32 id, bool ok) {
        if (jobIds.length == 0) return (bytes32(0), false);
        return (jobIds[i % jobIds.length], true);
    }

    function advance(uint256 i, bool asNoId) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu, address op,,) = vault.jobParties(id);
        address caller = asNoId ? NO_ID : op;
        vm.prank(caller);
        try pool.requestAdvance(id) {
            nAdv++;
            if (caller == NO_ID) ghostNoIdAdvances++;
            if (cu == custs[2]) ghostIneligibleAdvances++;
        } catch {}
    }

    function startAndDeliver(uint256 i, bool deliver) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (, address op,,) = vault.jobParties(id);
        vm.startPrank(op);
        try vault.startWork(id) {} catch {}
        try vault.recordExpense(id, 1, keccak256(abi.encode("r", nonce++))) {} catch {}
        if (deliver) { try vault.submitDelivery(id, keccak256("d")) {} catch {} }
        vm.stopPrank();
    }

    function accept(uint256 i) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu,,,) = vault.jobParties(id);
        vm.prank(cu);
        try vault.acceptDelivery(id) { nAcc++; } catch {}
    }

    function refund(uint256 i, uint256 by) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu, address op,,) = vault.jobParties(id);
        address caller = by % 3 == 0 ? cu : (by % 3 == 1 ? op : ADMIN);
        vm.prank(caller);
        try vault.refund(id) { nRef++; } catch {}
    }

    // Biased path: create, fund, advance, start, deliver; ends in accept, finalize or a refund.
    function fullCycle(uint256 o, uint256 c, uint256 pay, bool settle, uint256 by) external {
        address op = ops[o % 3];
        address cu = custs[c % 2];
        pay = bound(pay, 2e18, 5e18);
        vm.prank(op);
        bytes32 id;
        try vault.createJob(bytes32(nonce++), cu, op, pay, pay, keccak256("t"), uint64(block.timestamp + 1 days)) returns (bytes32 j) {
            id = j; jobIds.push(id);
        } catch { return; }
        _mint(cu, pay);
        vm.prank(cu); try vault.fund(id) { nFund++; } catch { return; }
        vm.prank(op); try pool.requestAdvance(id) { nAdv++; } catch {}
        vm.startPrank(op);
        vault.startWork(id);
        vault.submitDelivery(id, keccak256("d"));
        vm.stopPrank();
        if (settle) {
            if (by % 2 == 0) { vm.prank(cu); vault.acceptDelivery(id); }
            else { vm.warp(block.timestamp + vault.REVIEW_PERIOD()); vm.prank(op); vault.finalizeDelivery(id); }
            nAcc++;
        } else {
            if (by % 2 == 0) { vm.prank(op); vault.refund(id); }
            else { vm.prank(cu); vault.dispute(id); vm.prank(ADMIN); vault.resolveDispute(id, true); }
            nRef++;
        }
    }

    // Biased path for posted jobs: post, claim, maybe advance, deliver; ends in accept or refund.
    // Leaves the job claimed and live a third of the time, so the claim limit gets hit.
    function postedCycle(uint256 o, uint256 c, uint256 pay, uint256 ending) external {
        address op = ops[o % 3];
        address cu = custs[c % 3];
        pay = bound(pay, 2e18, 5e18);
        _mint(cu, pay);
        vm.prank(cu);
        bytes32 id;
        try vault.postJob(bytes32(nonce++), pay, pay, keccak256("t"), uint64(block.timestamp + 1 days)) returns (bytes32 j) {
            id = j; jobIds.push(id); nPost++;
        } catch { return; }
        vm.prank(op);
        try vault.claimJob(id, keccak256("t")) { nClaim++; } catch { return; }
        vm.prank(op); try pool.requestAdvance(id) { nAdv++; } catch {}
        if (ending % 3 == 2) return;
        vm.startPrank(op);
        vault.startWork(id);
        vault.submitDelivery(id, keccak256("d"));
        vm.stopPrank();
        if (ending % 3 == 0) { vm.prank(cu); vault.acceptDelivery(id); nAcc++; }
        else { vm.prank(op); vault.refund(id); nRef++; }
    }

    function finalize(uint256 i) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (, address op,,) = vault.jobParties(id);
        vm.prank(op);
        try vault.finalizeDelivery(id) { nAcc++; } catch {}
    }

    function disputeAndResolve(uint256 i, bool refundCustomer) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu,,,) = vault.jobParties(id);
        vm.prank(cu);
        try vault.dispute(id) {} catch {}
        vm.prank(ADMIN);
        try vault.resolveDispute(id, refundCustomer) { nRef++; } catch {}
    }

    /// An operator's handle changes for a while, then comes back.
    function flipIdentity(uint256 o, bool away) external {
        uint256 k = o % 3;
        registry.setHandle(ops[k], away ? "someone-else" : opHandles[k]);
    }

    /// An exit taken while everything is stopped: both contracts paused and the registry
    /// reverting. Exits must not depend on either, so the outcome is the same as unstressed.
    function stressedExit(uint256 i, uint256 kind) external {
        (bytes32 id, bool ok) = _job(i); if (!ok) return;
        (address cu, address op,,) = vault.jobParties(id);
        vm.startPrank(ADMIN);
        vault.setPaused(true);
        pool.setPaused(true);
        vm.stopPrank();
        registry.setBroken(true);

        if (kind % 3 == 0) { vm.prank(cu); try vault.acceptDelivery(id) { nAcc++; nStressed++; } catch {} }
        else if (kind % 3 == 1) { vm.prank(op); try vault.refund(id) { nRef++; nStressed++; } catch {} }
        else {
            address lp = lps[i % 3];
            vm.prank(lp); try pool.withdraw(1e18, lp, lp) { nWd++; nStressed++; } catch {}
        }

        registry.setBroken(false);
        vm.startPrank(ADMIN);
        pool.setPaused(false);
        vault.setPaused(false);
        vm.stopPrank();
    }

    function warp(uint256 s) external { vm.warp(block.timestamp + bound(s, 1, 3 days)); }

    function jobCount() external view returns (uint256) { return jobIds.length; }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 100
contract InvariantsTest is Test {
    JobVault vault;
    FloatPool pool;
    MockUSDT usdt;
    MockRegistry registry;
    Handler h;

    address constant ADMIN = address(0x5AFE);
    uint256 constant MAX_EXPOSURE = 100e18;
    uint256 constant MAX_ADVANCE = 2e18;

    // The three operator IDs, plus the ID an operator borrows under after flipIdentity.
    uint256[4] opIds;

    function setUp() public {
        usdt = new MockUSDT();
        registry = new MockRegistry();
        registry.setHandle(address(0x0901), "op-a");
        registry.setHandle(address(0x0902), "op-b");
        registry.setHandle(address(0x0903), "op-c");
        registry.setHandle(address(0xC01), "cust-a");
        registry.setHandle(address(0xC02), "cust-b");
        registry.setHandle(address(0xC03), "cust-c");
        opIds = [
            uint256(keccak256("op-a")),
            uint256(keccak256("op-b")),
            uint256(keccak256("op-c")),
            uint256(keccak256("someone-else"))
        ];

        vault = new JobVault(address(usdt), address(registry), ADMIN);
        pool = new FloatPool(address(usdt), address(registry), ADMIN);
        vm.startPrank(ADMIN);
        vault.wireFloatPool(address(pool));
        pool.wireJobVault(address(vault));
        vault.setMaxJobPayment(5e18);
        pool.setCaps(MAX_EXPOSURE, MAX_ADVANCE);
        pool.grantAdvanceEligibleCustomer(address(0xC01));
        pool.grantAdvanceEligibleCustomer(address(0xC02));
        pool.setDepositorAllowed(address(0x1D1), true);
        pool.setDepositorAllowed(address(0x1D2), true);
        pool.setDepositorAllowed(address(0x1D3), true);
        pool.setPaused(false);
        vault.setPaused(false);
        vm.stopPrank();

        h = new Handler(vault, pool, usdt, registry);
        h.deposit(0, 60e18); // start with a funded pool so advances are possible from call one
        h.deposit(1, 60e18);
        targetContract(address(h));
    }

    /// A fixed sequence through the handler, proving its paths really move money: advances are
    /// drawn, repaid and written off, and exits work while everything is stopped. The fuzzed
    /// runs below then explore around it.
    function test_handlerExercisesMoneyPaths() public {
        h.fullCycle(0, 0, 3e18, true, 0);   // advance, customer accepts
        h.fullCycle(1, 1, 3e18, true, 1);   // advance, operator finalizes after review
        h.fullCycle(2, 0, 3e18, false, 0);  // advance, operator refunds: write-off
        h.fullCycle(0, 1, 3e18, false, 1);  // advance, dispute resolved as refund: write-off
        h.createAndFund(1, 0, 3e18, 3e18, 1 days);
        h.advance(4, false);
        h.startAndDeliver(4, true);
        h.stressedExit(4, 0);               // accept while paused, registry down
        h.createAndFund(2, 1, 3e18, 3e18, 1 days);
        h.advance(5, false);
        h.stressedExit(5, 1);               // refund while paused, registry down
        h.stressedExit(0, 2);               // withdraw while paused, registry down
        h.postJobFor(0, 3e18, 3e18, 1 days);  // job 6: posted, claimed, advance, accepted
        h.claim(6, 4);                     // op-b, no losses
        h.advance(6, false);
        h.startAndDeliver(6, true);
        h.accept(6);
        h.postJobFor(1, 3e18, 3e18, 1 days);  // job 7: posted, then withdrawn unclaimed
        h.cancelPosted(7, false);

        assertEq(h.nAdv(), 7);
        assertEq(h.nAcc(), 4);
        assertEq(h.nRef(), 3);
        assertEq(h.nStressed(), 3);
        assertEq(h.nPost(), 2);
        assertEq(h.nClaim(), 1);
        assertEq(h.nCancelPosted(), 1);
        assertGt(pool.totalWrittenOff(), 0);
        assertEq(pool.totalOutstanding(), 0);

        invariant_poolCashMatchesBooks();
        invariant_sharesSum();
        invariant_outstandingMatchesOpenAdvances();
        invariant_lifetimeExposureCeiling();
        invariant_idNeverExceedsItsLimit();
        invariant_vaultHoldsLiveEscrow();
        invariant_claimsMatchLivePostedJobs();
        invariant_gateHolds();
        invariant_noValueCreated();
        invariant_solvencyOfIdle();
    }

    function invariant_poolCashMatchesBooks() public view {
        assertEq(usdt.balanceOf(address(pool)), pool.totalAssets() - pool.totalOutstanding() + pool.reserve());
    }

    function invariant_sharesSum() public view {
        uint256 s;
        for (uint256 i; i < 3; i++) s += pool.sharesOf(h.lps(i));
        assertEq(s, pool.totalShares());
    }

    function invariant_outstandingMatchesOpenAdvances() public view {
        uint256 open;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; i++) {
            (uint256 p,, bool o) = pool.openAdvanceOf(h.jobIds(i));
            if (o) open += p;
        }
        assertEq(open, pool.totalOutstanding());
        uint256 ids;
        for (uint256 i; i < 4; i++) ids += pool.idOutstanding(opIds[i]);
        assertEq(ids, pool.totalOutstanding());
    }

    function invariant_lifetimeExposureCeiling() public view {
        assertLe(pool.totalOutstanding() + pool.totalWrittenOff(), MAX_EXPOSURE);
        uint256 lost;
        for (uint256 i; i < 4; i++) lost += pool.writtenOffPrincipal(opIds[i]);
        assertEq(lost, pool.totalWrittenOff());
    }

    /// No Agent ID ever holds more open plus lost principal than its limit.
    function invariant_idNeverExceedsItsLimit() public view {
        for (uint256 i; i < 4; i++) {
            uint256 id = opIds[i];
            assertLe(pool.idOutstanding(id) + pool.writtenOffPrincipal(id), pool.idLimit(id));
        }
    }

    function invariant_vaultHoldsLiveEscrow() public view {
        uint256 live;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; i++) {
            JobVault.Job memory j = vault.getJob(h.jobIds(i));
            if (
                j.status == JobVault.JobStatus.Funded || j.status == JobVault.JobStatus.InProgress
                    || j.status == JobVault.JobStatus.Delivered || j.status == JobVault.JobStatus.Posted
            ) live += j.customerPayment;
        }
        assertEq(usdt.balanceOf(address(vault)), live);
        assertEq(vault.totalEscrowed(), live);
    }

    /// Each Agent ID's claim count is exactly its live claimed posted jobs, and never over the
    /// limit. A posted job has no operator until it is claimed.
    function invariant_claimsMatchLivePostedJobs() public view {
        uint256[4] memory live;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; i++) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            if (j.status == JobVault.JobStatus.Posted) {
                assertEq(j.operator, address(0));
                assertEq(j.operatorId, 0);
            }
            if (!vault.posted(id)) continue;
            if (
                j.status == JobVault.JobStatus.Funded || j.status == JobVault.JobStatus.InProgress
                    || j.status == JobVault.JobStatus.Delivered
            ) {
                for (uint256 k; k < 4; k++) if (j.operatorId == opIds[k]) live[k]++;
            }
        }
        for (uint256 k; k < 4; k++) {
            assertEq(vault.activeClaims(opIds[k]), live[k]);
            assertLe(live[k], vault.MAX_ACTIVE_CLAIMS());
        }
    }

    /// The Agent ID gate: a wallet with no Agent ID never creates a job or borrows, and a
    /// customer the admin never approved never backs an advance.
    function invariant_gateHolds() public view {
        assertEq(h.ghostNoIdJobs(), 0);
        assertEq(h.ghostNoIdAdvances(), 0);
        assertEq(h.ghostIneligibleAdvances(), 0);
        assertEq(usdt.balanceOf(h.NO_ID()), 0);
    }

    function invariant_noValueCreated() public view {
        uint256 total = usdt.balanceOf(address(pool)) + usdt.balanceOf(address(vault));
        for (uint256 i; i < 3; i++) {
            total += usdt.balanceOf(h.lps(i)) + usdt.balanceOf(h.ops(i)) + usdt.balanceOf(h.custs(i));
        }
        assertEq(total, h.ghostMinted());
    }

    function invariant_solvencyOfIdle() public view {
        assertGe(pool.totalAssets(), pool.totalOutstanding());
    }

    /// Proof that the run exercised the money paths rather than reverting through them.
    /// Visible with -vv.
    function afterInvariant() public view {
        console2.log("deposits withdrawals funded", h.nDep(), h.nWd(), h.nFund());
        console2.log("advances settled refunded", h.nAdv(), h.nAcc(), h.nRef());
        console2.log("posted claimed cancelledPosted", h.nPost(), h.nClaim(), h.nCancelPosted());
        console2.log("totalWrittenOff reserve stressedExits", pool.totalWrittenOff(), pool.reserve(), h.nStressed());
    }
}
