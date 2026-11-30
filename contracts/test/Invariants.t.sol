// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

// Stateful invariant fuzzing of JobVault, Floatline's one contract.
//
// A handler drives four operators and three customers (any holder can also take the customer
// seat on another holder's job), a wallet with no Agent ID and a donor through every path:
// create and fund with an exact or a wrong allowance, post and claim, ask, decline with or
// without a suggestion, re-ask, release all of an ask or part of it, start, deliver, and every
// ending (accept, finalize after the review period, dispute and either ruling, the operator's
// refund, the timeout refund by the customer or the Safe, cancel and cancelPosted). It also
// makes moves that must fail (asks over the cap, stale ask numbers, releases by anyone but the
// customer, releases below the minimum or above the ask, funding with a wrong allowance),
// flips identities in the registry, sends tokens straight to the vault, and takes every exit
// and decline while the vault is paused and the registry reverts.
//
// Each ask, decline, release, exit and releasable quote is checked against a reference model
// written from the spec (docs/design/customer-advances.md, section 10 as amended by section
// 19): before every call the handler predicts whether it must succeed, and counts any
// disagreement. Calls are made with try/catch or a low-level call, so a revert never stops a
// run; the invariants below are what must hold after every call.

import {Test, console2} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {Base} from "./Base.t.sol";
import {JobVault} from "../src/JobVault.sol";
import {AgentIdGate} from "../src/AgentIdGate.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockRegistry} from "./mocks/MockRegistry.sol";

contract JobVaultHandler is Test {
    JobVault public immutable vault;
    MockUSDT public immutable usdt;
    MockRegistry public immutable registry;

    address public constant SAFE = address(0x5AFE);
    address public constant NO_ID = address(0xBAD);
    address public constant DONOR = address(0xD0D0);
    bytes32 public constant TERMS = keccak256("terms");
    uint256 internal constant MIN = 0.1e18; // MIN_ADVANCE
    uint256 internal constant ONE = 1e18; // MIN_CREDIT_PRINCIPAL

    // Exits, by kind. In stressedExit, kind N_EXITS is declineAdvance.
    uint8 internal constant ACCEPT = 0;
    uint8 internal constant FINALIZE = 1;
    uint8 internal constant DISPUTE = 2;
    uint8 internal constant RESOLVE_REFUND = 3;
    uint8 internal constant RESOLVE_SETTLE = 4;
    uint8 internal constant REFUND_OP = 5;
    uint8 internal constant REFUND_CUST = 6;
    uint8 internal constant REFUND_SAFE = 7;
    uint8 internal constant CANCEL_CUST = 8;
    uint8 internal constant CANCEL_OP = 9;
    uint8 internal constant CANCEL_SAFE = 10;
    uint8 internal constant CANCEL_POSTED_CUST = 11;
    uint8 internal constant CANCEL_POSTED_SAFE = 12;
    uint8 public constant N_EXITS = 13;

    // What a call may move: into the vault (funding), or out of it to the operator (release,
    // settlement) or to the customer (refund, cancelPosted).
    uint8 internal constant IN = 0;
    uint8 internal constant RELEASE = 1;
    uint8 internal constant SETTLE = 2;
    uint8 internal constant BACK = 3;
    uint8 internal constant NONE = 4;

    // Holders 0-3 are the operators, 4-6 the customers (the Base fixture's wallets plus gina).
    address[7] public holders = [
        address(0x0901), address(0x0902), address(0xC003), address(0x0904),
        address(0xC001), address(0xC002), address(0xC0FF)
    ];
    // Handle 7 is the one any holder can be flipped to, so two wallets can share an Agent ID.
    string[8] internal handles = ["alice", "bob", "erin", "gina", "carol", "dave", "frank", "someone-else"];
    bytes32[13] internal exitNames = [
        bytes32("acceptDelivery"), bytes32("finalizeDelivery"), bytes32("dispute"),
        bytes32("resolveRefund"), bytes32("resolveSettle"), bytes32("refundByOperator"),
        bytes32("refundByCustomer"), bytes32("refundBySafe"), bytes32("cancelByCustomer"),
        bytes32("cancelByOperator"), bytes32("cancelBySafe"), bytes32("cancelPostedByCustomer"),
        bytes32("cancelPostedBySafe")
    ];

    bytes32[] public jobIds;
    uint256 public nonce;
    uint256 public ghostMinted;
    uint256 public ghostDonated;

    // Per job: what the vault actually pulled in and paid out, read from the token's log.
    mapping(bytes32 => uint256) public fundedIn;
    mapping(bytes32 => uint256) public paidRelease; // released early to the operator
    mapping(bytes32 => uint256) public paidNet; // paid to the operator at settlement
    mapping(bytes32 => uint256) public paidBack; // returned to the customer
    mapping(bytes32 => uint256) public releaseCount;
    mapping(bytes32 => uint256) public ghostReleased;

    // Every one of these must stay 0.
    uint256 public badPayee; // tokens left the vault to anyone but the job's operator or customer
    uint256 public badPayer; // tokens entered the vault from anyone but the job's customer
    uint256 public inexactFunding; // fund or postJob succeeded with an allowance other than the price
    uint256 public allowanceLeft; // an allowance was left after the pull
    uint256 public capViolations; // a release outside [min release, min(ask, cap before)] or over 85% / budget
    uint256 public releaseEventMismatch; // AdvanceReleased did not carry the cap measured before the release
    uint256 public quoteMismatch; // releasable disagreed with the reference model
    uint256 public wrongCallerReleases; // a release from anyone but the customer succeeded
    uint256 public staleReleases; // a release against an old ask number succeeded
    uint256 public overCapAsks; // an ask over the cap or under the minimum succeeded
    uint256 public noIdMoves; // create, post, fund, claim, ask or release with a party holding no Agent ID
    uint256 public identityBypass; // an ask or release with a party whose Agent ID changed
    uint256 public askMismatch;
    uint256 public declineMismatch;
    uint256 public releaseMismatch;
    uint256 public exitMismatch;
    uint256 public lifecycleMismatch; // startWork or submitDelivery disagreed with the model
    uint256 public recordMismatch; // a settlement or refund changed the credit record wrongly
    uint256 public lateDeliveries; // a delivery at or after the deadline succeeded
    uint256 public stressedBlocked; // an exit or decline that was due failed while stopped
    uint256 public stressedNewRisk; // an ask or release succeeded while stopped
    uint256 public stressedWrongError; // a paused ask or release did not revert EnforcedPause first

    // Coverage, logged in the summary.
    mapping(bytes32 => uint256) public calls; // handler actions invoked
    mapping(bytes32 => uint256) public oks; // vault moves that succeeded, and must-fail attempts made
    mapping(uint256 => uint256) public stressedOks; // exits (and declines) that succeeded while stopped

    struct Rec {
        uint256 accepted;
        uint256 repaid;
        uint256 settled;
        uint256 writtenOff;
        uint256 penalties;
        uint256 lost;
        uint256 pair;
        uint256 granted;
        uint256 custWriteOffs;
        uint256 custLost;
        uint256 totalLost;
    }

    struct Pre {
        uint256 openAsk;
        uint8 asks;
        uint256 cap;
        uint256 rate;
        uint256 t0;
        uint256 operatorId;
        uint256 customerId;
        address operator;
        address customer;
        uint256 price;
        uint256 budget;
    }

    constructor(JobVault v, MockUSDT u, MockRegistry r) {
        vault = v;
        usdt = u;
        registry = r;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Views for the invariants
    // ─────────────────────────────────────────────────────────────────────

    function jobCount() external view returns (uint256) {
        return jobIds.length;
    }

    function idAt(uint256 k) external view returns (uint256) {
        return uint256(keccak256(bytes(handles[k])));
    }

    // ── Reference model, written from section 7 as amended by A4 ──

    /// max(3000, min(8500, 5000 + 500·accepted) − 1500·penalties)
    function refRate(uint256 id) public view returns (uint256) {
        uint256 grown = 5000 + 500 * uint256(vault.acceptedJobs(id));
        if (grown > 8500) grown = 8500;
        int256 r = int256(grown) - int256(1500 * uint256(vault.penaltyJobs(id)));
        return r < 3000 ? 3000 : uint256(r);
    }

    /// min(1.8 + 0.5·accepted, 10)
    function refLimit(uint256 id) public view returns (uint256) {
        uint256 l = 1.8e18 + 0.5e18 * uint256(vault.acceptedJobs(id));
        return l > 10e18 ? 10e18 : l;
    }

    /// max(0, limit − outstanding − lost)
    function refHeadroom(uint256 id) public view returns (uint256) {
        uint256 used = vault.idOutstanding(id) + vault.writtenOffPrincipal(id);
        uint256 l = refLimit(id);
        return used >= l ? 0 : l - used;
    }

    /// min(floor(price · rate / 10000), headroom, budget)
    function refCap(bytes32 id) public view returns (uint256 cap) {
        JobVault.Job memory j = vault.getJob(id);
        cap = j.customerPayment * refRate(j.operatorId) / 10_000;
        uint256 hr = refHeadroom(j.operatorId);
        if (hr < cap) cap = hr;
        if (j.maxOperatingBudget < cap) cap = j.maxOperatingBudget;
    }

    /// max(0.10, ceil(ask / 4))
    function refMinRelease(uint256 ask_) public pure returns (uint256 m) {
        m = ask_ / 4;
        if (m * 4 < ask_) m += 1;
        if (m < MIN) m = MIN;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Actions: entering jobs
    // ─────────────────────────────────────────────────────────────────────

    /// An operator (or the wallet with no Agent ID) creates a job for a customer (or for the
    /// wallet with no Agent ID), which the customer funds with an exact or a wrong allowance.
    function createAndFund(uint256 o, uint256 c, uint256 pay, uint256 budget, uint256 dl, uint256 mode) external {
        calls["createAndFund"]++;
        address op = o % 9 == 8 ? NO_ID : _operator(o);
        address cu = c % 11 == 10 ? NO_ID : _customer(c);
        pay = _bound(pay, 1e18, 6e18);
        budget = _bound(budget, 0, pay);
        uint64 deadline = uint64(block.timestamp + _bound(dl, 30 minutes, 8 days));
        bytes32 id = _createJob(op, cu, pay, budget, deadline);
        if (id == bytes32(0)) return;
        if (mode % 5 == 4) {
            // Left unfunded, for cancel and late funding; two times in three it is cancelled at
            // once, while the vault is stopped.
            if ((mode / 5) % 3 != 2) _stressed(id, CANCEL_CUST + (mode / 15) % 3, mode / 45);
            return;
        }
        _fund(id, mode / 5);
    }

    /// Funding a job later (or again), with an exact or a wrong allowance.
    function fund(uint256 i, uint256 mode) external {
        calls["fund"]++;
        (bytes32 id, bool ok) = _job(i);
        if (ok) _fund(id, mode);
    }

    /// A customer (or the wallet with no Agent ID) posts a funded job for anyone to claim.
    function postJobFor(uint256 c, uint256 pay, uint256 budget, uint256 dl, uint256 mode) external {
        calls["postJobFor"]++;
        address cu = c % 11 == 10 ? NO_ID : _customer(c);
        pay = _bound(pay, 1e18, 6e18);
        budget = _bound(budget, 0, pay);
        _post(cu, pay, budget, uint64(block.timestamp + _bound(dl, 30 minutes, 8 days)), mode);
    }

    /// Someone claims a job: an operator, the job's own customer, or the wallet with no Agent ID.
    function claim(uint256 i, uint256 o) external {
        calls["claim"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        uint256 k = o % 7;
        address caller = k == 5 ? NO_ID : (k == 6 ? vault.getJob(id).customer : _operator(o));
        _claim(id, caller);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Actions: the negotiation, one move at a time
    // ─────────────────────────────────────────────────────────────────────

    /// An ask by the operator, the customer or a stranger: the whole cap, an amount within
    /// it, an amount over it, or one under the minimum.
    function ask(uint256 i, uint256 amt, uint256 mode) external {
        calls["ask"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        JobVault.Job memory j = vault.getJob(id);
        uint256 m = mode % 8;
        address caller = m == 6 ? j.customer : (m == 7 ? _stranger(j, mode / 8) : _sender(j.operator));
        if (m >= 6) oks["try.wrongCallerAsk"]++;
        uint256 cap = j.operatorId == 0 ? 0 : refCap(id);
        uint256 a = (mode / 64) % 5;
        uint256 amount;
        if (a <= 1) {
            amount = cap < MIN ? MIN : cap; // the whole cap
        } else if (a == 2) {
            amount = _bound(amt, MIN, cap < MIN ? MIN : cap);
        } else if (a == 3) {
            amount = cap + 1 + amt % 1e18; // over the cap
            oks["try.overCapAsk"]++;
        } else {
            amount = amt % MIN; // under the minimum
        }
        _doAsk(id, caller, amount);
    }

    /// A decline by the customer (or a wrong caller), against the current or a stale ask
    /// number, plain, with a valid suggestion, or with one that is not lower or too small.
    function decline(uint256 i, uint256 sug, uint256 mode) external {
        calls["decline"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        JobVault.Job memory j = vault.getJob(id);
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        uint256 m = mode % 6;
        address caller = m == 4 ? _sender(j.operator) : (m == 5 ? _stranger(j, mode / 6) : j.customer);
        uint256 v = (mode / 36) % 4;
        uint8 askNo = v == 2 ? asks + 1 : (v == 3 && asks > 0 ? asks - 1 : asks);
        uint256 sm = (mode / 144) % 5;
        uint256 s;
        if (sm == 1 || sm == 2) s = openAsk > MIN ? _bound(sug, MIN, uint256(openAsk) - 1) : MIN;
        else if (sm == 3) s = uint256(openAsk) + sug % 1e18; // not lower than the ask
        else if (sm == 4) s = 1 + sug % (MIN - 1); // nonzero, under the minimum
        _doDecline(id, caller, askNo, s);
    }

    /// A release by the customer or a wrong caller (operator, Safe, no-ID wallet, stranger),
    /// against the current or a stale ask number: the full ask, the largest allowed amount, a
    /// partial amount, the minimum, one unit under it, or more than the ask.
    function release(uint256 i, uint256 amt, uint256 mode) external {
        calls["release"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        (address caller, uint8 askNo) = _releaseCallerAndNumber(id, mode);
        uint256 amount = _releaseAmount(id, _openAsk(id), amt, (mode / 500) % 6);
        _doRelease(id, caller, askNo, amount);
    }

    function _releaseCallerAndNumber(bytes32 id, uint256 mode) internal returns (address caller, uint8 askNo) {
        JobVault.Job memory j = vault.getJob(id);
        (,, uint8 asks) = vault.advances(id);
        uint256 cm = mode % 10;
        caller = j.customer;
        if (cm == 6) caller = _sender(j.operator);
        else if (cm == 7) caller = SAFE;
        else if (cm == 8) caller = NO_ID;
        else if (cm == 9) caller = _stranger(j, mode / 10);
        if (cm >= 6) oks["try.wrongCallerRelease"]++;
        uint256 v = (mode / 100) % 5;
        askNo = asks;
        if (v == 3) askNo = asks + 1;
        else if (v == 4 && asks > 0) askNo = asks - 1;
        if (askNo != asks) oks["try.staleRelease"]++;
    }

    /// The negotiation in one go on the first job (from i) where an ask is possible now.
    function negotiate(uint256 i, uint256 flow, uint256 seedA, uint256 seedR) external {
        calls["negotiate"]++;
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 8; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            if (vault.releasable(id).askBlocker == 0) {
                _negotiateOn(id, flow, seedA, seedR);
                return;
            }
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Actions: work and every ending
    // ─────────────────────────────────────────────────────────────────────

    function startAndDeliver(uint256 i, uint256 mode) external {
        calls["startAndDeliver"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        _start(id);
        address op = _sender(vault.getJob(id).operator);
        vm.prank(op);
        try vault.recordExpense(id, 1, keccak256(abi.encode("receipt", ++nonce))) {} catch {}
        if (mode % 3 != 0) _deliver(id);
    }

    // In the exit actions below, `bias` % 4 != 0 (three times in four) moves the call to the
    // first job from i on which that exit is due, so exits that must succeed are taken often;
    // otherwise the job is job i, whatever its state, so exits that must fail are tried too.

    function accept(uint256 i, uint256 bias) external {
        calls["accept"]++;
        (bytes32 id, bool ok) = _pickFor(i, ACCEPT, bias);
        if (ok) _tryExit(id, ACCEPT);
    }

    function finalize(uint256 i, uint256 bias) external {
        calls["finalize"]++;
        (bytes32 id, bool ok) = _pickFor(i, FINALIZE, bias);
        if (ok) _tryExit(id, FINALIZE);
    }

    /// The customer disputes; then the Safe rules a refund, rules a settlement, or (one time
    /// in three) leaves the dispute open for later.
    function disputeAndResolve(uint256 i, uint256 mode) external {
        calls["disputeAndResolve"]++;
        (bytes32 id, bool ok) = _pickFor(i, DISPUTE, mode / 3);
        if (!ok) return;
        _tryExit(id, DISPUTE);
        uint256 m = mode % 3;
        if (m != 0) _tryExit(id, m == 1 ? RESOLVE_REFUND : RESOLVE_SETTLE);
    }

    /// The Safe rules on a dispute left open.
    function resolve(uint256 i, uint256 mode) external {
        calls["resolve"]++;
        uint8 kind = mode % 2 == 0 ? RESOLVE_REFUND : RESOLVE_SETTLE;
        (bytes32 id, bool ok) = _pickFor(i, kind, mode / 2);
        if (ok) _tryExit(id, kind);
    }

    /// A refund by the operator (any time), or by the customer or the Safe (timeout only).
    function refund(uint256 i, uint256 by) external {
        calls["refund"]++;
        uint256 b = by % 3;
        uint8 kind = b == 0 ? REFUND_OP : (b == 1 ? REFUND_CUST : REFUND_SAFE);
        (bytes32 id, bool ok) = _pickFor(i, kind, by / 3);
        if (ok) _tryExit(id, kind);
    }

    /// The customer, the operator or the Safe cancels a job that was never funded. Unfunded
    /// jobs are rare (most get funded), so on the biased path, when none is waiting, a new one
    /// is created to cancel; one time in three the cancel is taken while the vault is stopped.
    function cancel(uint256 i, uint256 by) external {
        calls["cancel"]++;
        uint8 kind = uint8(CANCEL_CUST + by % 3);
        uint256 bias = by / 3;
        (bytes32 id, bool ok) = _pickFor(i, kind, bias);
        if (bias % 4 != 0 && !(ok && _isDue(id, kind))) {
            id = _createJob(_operator(i), _customer(i % 3), 2e18, 1e18, uint64(block.timestamp + 1 days));
            ok = id != bytes32(0);
        }
        if (!ok) return;
        if ((bias / 4) % 3 == 0) _stressed(id, kind, bias / 12);
        else _tryExit(id, kind);
    }

    /// The customer (any time) or the Safe (after the deadline) withdraws an unclaimed post.
    function cancelPosted(uint256 i, uint256 mode) external {
        calls["cancelPosted"]++;
        uint8 kind = mode % 2 == 0 ? CANCEL_POSTED_CUST : CANCEL_POSTED_SAFE;
        (bytes32 id, bool ok) = _pickFor(i, kind, mode / 2);
        if (ok) _tryExit(id, kind);
    }

    function _pickFor(uint256 i, uint8 kind, uint256 bias) internal view returns (bytes32 id, bool ok) {
        (id, ok) = _job(i);
        if (!ok || bias % 4 == 0) return (id, ok);
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 c = jobIds[(i % n + t) % n];
            if (_isDue(c, kind)) return (c, true);
        }
    }

    /// Biased path: create, fund, negotiate, then deliver and end in accept (0-2), finalize
    /// (3), the operator's refund (4) or a ruling either way (5 refund, 6 settle); or never
    /// deliver and take the timeout refund (7); or leave the job delivered (8) or delivered
    /// and disputed (9), for later exits (stressed or not) to find.
    function fullCycle(uint256 o, uint256 c, uint256 pay, uint256 flow, uint256 ending, uint256 seedA, uint256 seedR)
        external
    {
        calls["fullCycle"]++;
        _fullCycle(_operator(o), _customer(c), pay, flow, ending, seedA, seedR);
    }

    /// One customer accepts a job from each operator in turn, each with a release of the
    /// whole cap: with releases of at least 1 USDT this reaches the customer's limit of three
    /// credits granted, and the fourth acceptance must grant none.
    function creditRound(uint256 c, uint256 pay, uint256 first) external {
        calls["creditRound"]++;
        address cu = _customer(c);
        for (uint256 k; k < 4; ++k) {
            _fullCycle(_operator(first % 4 + k), cu, pay, 1 << 14, 0, 0, 0);
        }
    }

    function _fullCycle(
        address op,
        address cu,
        uint256 pay,
        uint256 flow,
        uint256 ending,
        uint256 seedA,
        uint256 seedR
    ) internal {
        pay = _bound(pay, 2e18, 5e18);
        uint256 budget = (flow >> 12) % 4 == 3 ? pay / 4 : pay; // sometimes the budget binds the cap
        bytes32 id = _createJob(op, cu, pay, budget, uint64(block.timestamp + 1 days));
        if (id == bytes32(0) || !_fund(id, 0)) return;
        _negotiateOn(id, flow, seedA, seedR);
        uint256 e = ending % 10;
        if (e == 7) {
            // Never delivered: the customer (or the Safe) takes the timeout refund at the deadline.
            vm.warp(vault.getJob(id).deadline);
            _end(id, (flow >> 19) % 2 == 0 ? REFUND_CUST : REFUND_SAFE, flow);
            return;
        }
        _start(id);
        _deliver(id);
        if (e <= 2) {
            _end(id, ACCEPT, flow);
        } else if (e == 3) {
            vm.warp(block.timestamp + vault.REVIEW_PERIOD());
            _end(id, FINALIZE, flow);
        } else if (e == 4) {
            _end(id, REFUND_OP, flow);
        } else if (e == 5 || e == 6) {
            _end(id, DISPUTE, flow);
            _end(id, e == 5 ? RESOLVE_REFUND : RESOLVE_SETTLE, flow >> 1);
        } else if (e == 9) {
            _end(id, DISPUTE, flow);
        }
    }

    /// Biased path for posted jobs: post, claim, negotiate, then deliver and accept (0), the
    /// operator's refund (1) or a refund ruling (2); or leave the job claimed and live (3), so
    /// the operator's claim limit gets hit; or leave it delivered (4).
    function postedCycle(uint256 o, uint256 c, uint256 pay, uint256 flow, uint256 ending, uint256 seedA, uint256 seedR)
        external
    {
        calls["postedCycle"]++;
        pay = _bound(pay, 2e18, 5e18);
        uint256 budget = (flow >> 12) % 4 == 3 ? pay / 4 : pay;
        bytes32 id = _post(_customer(c), pay, budget, uint64(block.timestamp + 1 days), 0);
        if (id == bytes32(0) || !_claim(id, _operator(o))) return;
        _negotiateOn(id, flow, seedA, seedR);
        uint256 e = ending % 5;
        if (e == 3) return;
        _start(id);
        _deliver(id);
        if (e == 0) {
            _end(id, ACCEPT, flow);
        } else if (e == 1) {
            _end(id, REFUND_OP, flow);
        } else if (e == 2) {
            _end(id, DISPUTE, flow);
            _end(id, RESOLVE_REFUND, flow >> 1);
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Actions: the world around the vault
    // ─────────────────────────────────────────────────────────────────────

    /// A holder's handle changes (to one another holder may share), lapses, or comes back.
    function flipIdentity(uint256 who, uint256 mode) external {
        calls["flipIdentity"]++;
        uint256 k = who % 7;
        uint256 m = mode % 4;
        if (m == 2) registry.setHandle(holders[k], handles[7]);
        else if (m == 3) registry.clear(holders[k]);
        else registry.setHandle(holders[k], handles[k]);
    }

    /// The vault is stopped: paused and the registry reverting, paused only, or the registry
    /// reverting only. An ask and a release must revert (EnforcedPause first when paused);
    /// releasable must still answer; then one exit or a decline is taken, and it must succeed
    /// exactly when its own conditions hold, as if nothing were stopped. Three times in four
    /// the exit is one that is due on the job (or on one of the next few), so the stopped
    /// vault is tested mostly on exits that must succeed.
    function stressedExit(uint256 i, uint256 kind, uint256 mode) external {
        calls["stressedExit"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        uint256 k = kind % (N_EXITS + 1);
        if ((kind >> 8) % 4 != 0) (id, k) = _dueExit(i, k);
        _stressed(id, k, mode);
    }

    /// Exit k (N_EXITS: a plain decline of the current ask) on this job while the vault is
    /// stopped (mode % 3: 0 paused and registry down, 1 paused, 2 registry down).
    function _stressed(bytes32 id, uint256 k, uint256 mode) internal {
        uint256 m = mode % 3;
        bool paused = m != 2;
        bool broken = m != 1;
        if (paused) {
            vm.prank(SAFE);
            vault.setPaused(true);
        }
        if (broken) registry.setBroken(true);

        _stressedNewRisk(id, paused);
        _checkQuote(id);
        bool expected;
        bool done;
        if (k == N_EXITS) {
            address cu = vault.getJob(id).customer;
            (,, uint8 asks) = vault.advances(id);
            expected = _declineOk(id, cu, asks, 0);
            done = _doDecline(id, cu, asks, 0);
        } else {
            (expected, done) = _tryExit(id, uint8(k));
        }
        if (expected && !done) stressedBlocked++;
        if (done) stressedOks[k]++;

        if (broken) registry.setBroken(false);
        if (paused) {
            vm.prank(SAFE);
            vault.setPaused(false);
        }
    }

    /// Take an exit in a biased path, while stopped when (flow >> 15) % 4 == 1.
    function _end(bytes32 id, uint8 kind, uint256 flow) internal {
        if ((flow >> 15) % 4 == 1) _stressed(id, kind, flow >> 17);
        else _tryExit(id, kind);
    }

    /// The first job (from i) on which exit k0 is due (kind N_EXITS is a decline); failing
    /// that, the first job with any exit due, and one of its due exits; failing that, job i
    /// and k0.
    function _dueExit(uint256 i, uint256 k0) internal view returns (bytes32, uint256) {
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            if (_isDue(id, k0)) return (id, k0);
        }
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            JobVault.JobStatus s = vault.getJob(id).status;
            if (s == JobVault.JobStatus.Accepted || s == JobVault.JobStatus.Refunded) continue; // ended
            if (s == JobVault.JobStatus.Cancelled) continue;
            uint256[14] memory due;
            uint256 m;
            for (uint256 k; k <= N_EXITS; ++k) {
                if (_isDue(id, k)) due[m++] = k;
            }
            if (m > 0) return (id, due[k0 % m]);
        }
        return (jobIds[i % n], k0);
    }

    function _isDue(bytes32 id, uint256 k) internal view returns (bool expected) {
        if (k == N_EXITS) {
            (,, uint8 asks) = vault.advances(id);
            return _declineOk(id, vault.getJob(id).customer, asks, 0);
        }
        (, expected,,) = _plan(id, uint8(k));
    }

    /// Someone sends USDT straight to the vault. No job owns it and no path pays it out.
    function donate(uint256 amt) external {
        calls["donate"]++;
        amt = _bound(amt, 1, 5e18);
        _mint(DONOR, amt);
        vm.prank(DONOR);
        usdt.transfer(address(vault), amt);
        ghostDonated += amt;
        oks["donation"]++;
    }

    function warp(uint256 s) external {
        calls["warp"]++;
        vm.warp(block.timestamp + _bound(s, 1, 1 days));
    }

    /// Jump to a boundary of one job: a second before its deadline, the deadline, a second
    /// before the review period ends, or its end.
    function warpToEdge(uint256 i, uint256 which) external {
        calls["warpToEdge"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        uint256 deadline = vault.getJob(id).deadline;
        uint256 reviewEnd = uint256(vault.deliveredAt(id)) + vault.REVIEW_PERIOD();
        uint256 w = which % 4;
        uint256 t = w == 0 ? deadline - 1 : (w == 1 ? deadline : (w == 2 ? reviewEnd - 1 : reviewEnd));
        if (t > block.timestamp) vm.warp(t);
    }

    // ─────────────────────────────────────────────────────────────────────
    // The negotiation in one go
    // ─────────────────────────────────────────────────────────────────────

    // flow bits: 1 over-cap ask first; 2 an ask by the customer; 4 decline; 8 with a
    // suggestion; 16 re-ask (after a decline: at the suggestion; without one: a replacement,
    // then a release against the replaced number); 32 releases by wrong callers; 64 a release
    // with a stale number; 128 a release under the minimum; 512 partial release.
    // (flow >> 10) % 4 == 3 leaves the ask open; (flow >> 12) % 4 == 3 sets budget = price / 4;
    // (flow >> 14) % 2 == 1 makes the opening ask the whole cap.
    function _negotiateOn(bytes32 id, uint256 flow, uint256 seedA, uint256 seedR) internal {
        (bool ok, uint8 n) = _openingAsk(id, flow, seedA);
        if (!ok) return;
        uint256 other = uint256(keccak256(abi.encode(seedA)));
        if (flow & 4 != 0) (ok, n) = _declineThenReask(id, n, flow, other, seedR);
        else if (flow & 16 != 0) (ok, n) = _replaceAsk(id, n, other);
        if (!ok) return;
        _releaseOpenAsk(id, n, flow, seedR);
    }

    function _openingAsk(bytes32 id, uint256 flow, uint256 seedA) internal returns (bool, uint8) {
        JobVault.Job memory j = vault.getJob(id);
        if (j.operatorId == 0 || vault.releasable(id).askBlocker != 0) return (false, 0);
        uint256 cap = refCap(id);
        if (cap < MIN) return (false, 0);
        if (flow & 1 != 0) {
            oks["try.overCapAsk"]++;
            _doAsk(id, j.operator, cap + 1 + seedA % 1e17);
        }
        if (flow & 2 != 0) {
            oks["try.wrongCallerAsk"]++;
            _doAsk(id, j.customer, MIN);
        }
        // Half the time the whole cap (so releases of 1 USDT or more, and credits, are common).
        return _doAsk(id, j.operator, (flow >> 14) % 2 == 1 ? cap : _bound(seedA, MIN, cap));
    }

    /// The customer declines (with a suggestion when flow bit 8 is set); with flow bit 16 the
    /// operator asks again, at the suggestion if there was one.
    function _declineThenReask(bytes32 id, uint8 n, uint256 flow, uint256 other, uint256 seedR)
        internal
        returns (bool, uint8)
    {
        uint256 asked = _openAsk(id);
        uint256 s = (flow & 8 != 0 && asked > MIN) ? _bound(seedR, MIN, asked - 1) : 0;
        if (s == 0 && (flow >> 15) % 4 == 1) {
            _stressed(id, N_EXITS, flow >> 17); // a plain decline while the vault is stopped
            if (_openAsk(id) != 0) return (false, n);
        } else if (!_doDecline(id, vault.getJob(id).customer, n, s)) {
            return (false, n);
        }
        if (flow & 16 == 0) return (false, n); // declined; the operator does not ask again
        uint256 again = s != 0 ? s : _bound(other, MIN, _capOrMin(id));
        return _doAsk(id, vault.getJob(id).operator, again);
    }

    /// The operator replaces the open ask; a release against the replaced number must fail.
    function _replaceAsk(bytes32 id, uint8 n, uint256 other) internal returns (bool, uint8) {
        JobVault.Job memory j = vault.getJob(id);
        (bool ok, uint8 n2) = _doAsk(id, j.operator, _bound(other, MIN, _capOrMin(id)));
        if (!ok) return (false, n);
        oks["try.staleRelease"]++;
        _doRelease(id, j.customer, n, _openAsk(id));
        return (true, n2);
    }

    function _releaseOpenAsk(bytes32 id, uint8 n, uint256 flow, uint256 seedR) internal {
        JobVault.Job memory j = vault.getJob(id);
        uint256 openAsk = _openAsk(id);
        if (flow & 32 != 0) {
            oks["try.wrongCallerRelease"]++;
            _doRelease(id, j.operator, n, openAsk);
            _doRelease(id, SAFE, n, openAsk);
            _doRelease(id, NO_ID, n, openAsk);
            _doRelease(id, _stranger(j, flow >> 20), n, openAsk);
        }
        if (flow & 64 != 0) {
            oks["try.staleRelease"]++;
            _doRelease(id, j.customer, n + 1, openAsk);
        }
        if (flow & 128 != 0) {
            oks["try.belowMinRelease"]++;
            _doRelease(id, j.customer, n, refMinRelease(openAsk) - 1);
        }
        if ((flow >> 10) % 4 == 3) return; // left open: it lapses at delivery or the deadline
        uint256 cap = refCap(id);
        uint256 maxR = openAsk < cap ? openAsk : cap;
        uint256 minR = refMinRelease(openAsk);
        uint256 amount = (flow & 512 != 0 && maxR > minR) ? _bound(seedR, minR, maxR - 1) : maxR;
        _doRelease(id, j.customer, n, amount);
    }

    function _releaseAmount(bytes32 id, uint256 openAsk, uint256 amt, uint256 pick) internal returns (uint256) {
        uint256 cap = vault.getJob(id).operatorId == 0 ? 0 : refCap(id);
        uint256 minR = refMinRelease(openAsk);
        uint256 maxR = openAsk < cap ? openAsk : cap;
        if (pick == 0) return openAsk;
        if (pick == 1) return maxR;
        if (pick == 2) return _bound(amt, minR, maxR > minR ? maxR : minR);
        if (pick == 3) return minR;
        if (pick == 4) {
            oks["try.belowMinRelease"]++;
            return minR - 1;
        }
        return openAsk + 1 + amt % 1e18; // above the ask
    }

    // ─────────────────────────────────────────────────────────────────────
    // Model-checked moves
    // ─────────────────────────────────────────────────────────────────────

    function _doAsk(bytes32 id, address caller, uint256 amount) internal returns (bool ok, uint8 askNo) {
        bool expected = _askOk(id, caller, amount);
        _checkQuote(id);
        JobVault.Job memory j = vault.getJob(id);
        uint256 capBefore = j.operatorId == 0 ? 0 : refCap(id);
        (,, uint8 asksBefore) = vault.advances(id);
        uint256 t0 = usdt.transferCount();
        vm.prank(caller);
        try vault.requestAdvance(id, amount, keccak256(abi.encode("ask", id, asksBefore))) returns (uint8 n) {
            ok = true;
            askNo = n;
        } catch {}
        if (ok) _afterAsk(id, j, caller, amount, capBefore, asksBefore, askNo, t0);
        if (ok != expected) askMismatch++;
    }

    function _afterAsk(
        bytes32 id,
        JobVault.Job memory j,
        address caller,
        uint256 amount,
        uint256 capBefore,
        uint8 asksBefore,
        uint8 n,
        uint256 t0
    ) internal {
        oks["requestAdvance"]++;
        if (n > 1) oks["reask"]++;
        (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
        if (n != asksBefore + 1 || asks != n || openAsk != amount || released != 0) askMismatch++;
        if (usdt.transferCount() != t0) askMismatch++; // an ask moves no money
        if (amount < MIN || amount > capBefore) overCapAsks++;
        uint256 live = _liveId(caller);
        if (live == 0) noIdMoves++;
        else if (live != j.operatorId || _liveId(j.customer) != j.customerId) identityBypass++;
    }

    function _doDecline(bytes32 id, address caller, uint8 askNo, uint256 suggested) internal returns (bool ok) {
        bool expected = _declineOk(id, caller, askNo, suggested);
        (, uint128 releasedBefore, uint8 asksBefore) = vault.advances(id);
        uint256 t0 = usdt.transferCount();
        vm.prank(caller);
        try vault.declineAdvance(id, askNo, suggested, keccak256(abi.encode("decline", id, askNo))) {
            ok = true;
        } catch {}
        if (ok) {
            oks["declineAdvance"]++;
            if (suggested != 0) oks["declineSuggest"]++;
            (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
            if (openAsk != 0 || released != releasedBefore || asks != asksBefore) declineMismatch++;
            if (usdt.transferCount() != t0) declineMismatch++; // a decline moves no money
        }
        if (ok != expected) declineMismatch++;
    }

    function _doRelease(bytes32 id, address caller, uint8 askNo, uint256 amount) internal returns (bool ok) {
        bool expected = _releaseOk(id, caller, askNo, amount);
        _checkQuote(id);
        Pre memory p = _pre(id);
        vm.recordLogs();
        vm.prank(caller);
        try vault.releaseAdvance(id, askNo, amount, keccak256(abi.encode("release", id, askNo))) {
            ok = true;
        } catch {}
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (ok) _afterRelease(id, caller, askNo, amount, p, logs);
        if (ok != expected) releaseMismatch++;
    }

    function _pre(bytes32 id) internal view returns (Pre memory p) {
        JobVault.Job memory j = vault.getJob(id);
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        p.openAsk = openAsk;
        p.asks = asks;
        p.operatorId = j.operatorId;
        p.customerId = j.customerId;
        p.operator = j.operator;
        p.customer = j.customer;
        p.price = j.customerPayment;
        p.budget = j.maxOperatingBudget;
        if (j.operatorId != 0) {
            p.cap = refCap(id);
            p.rate = refRate(j.operatorId);
        }
        p.t0 = usdt.transferCount();
    }

    function _afterRelease(bytes32 id, address caller, uint8 askNo, uint256 amount, Pre memory p, Vm.Log[] memory logs)
        internal
    {
        _track(id, p.t0, RELEASE);
        oks["releaseAdvance"]++;
        oks[amount < p.openAsk ? bytes32("releasePartial") : bytes32("releaseFull")]++;
        releaseCount[id]++;
        ghostReleased[id] = amount;
        if (caller != p.customer) wrongCallerReleases++;
        if (askNo != p.asks) staleReleases++;
        // Section 10, invariant 5: within the ask's range and the cap measured just before.
        if (
            amount < refMinRelease(p.openAsk) || amount > p.openAsk || amount > p.cap
                || amount > p.price * 8500 / 10_000 || amount > p.budget
        ) capViolations++;
        uint256 o = _liveId(p.operator);
        uint256 c = _liveId(p.customer);
        if (o == 0 || c == 0) noIdMoves++;
        else if (o != p.operatorId || c != p.customerId) identityBypass++;
        (uint128 openAsk, uint128 released,) = vault.advances(id);
        if (openAsk != 0 || released != amount || paidRelease[id] != amount) releaseMismatch++;
        _checkReleaseEvent(logs, askNo, amount, p);
    }

    /// A6: the event carries the cap and rate measured before the money moved.
    function _checkReleaseEvent(Vm.Log[] memory logs, uint8 askNo, uint256 amount, Pre memory p) internal {
        uint256 seen;
        for (uint256 k; k < logs.length; ++k) {
            if (logs[k].emitter != address(vault) || logs[k].topics[0] != JobVault.AdvanceReleased.selector) continue;
            seen++;
            (uint8 n, uint256 amt, uint256 cap, uint16 rate,) =
                abi.decode(logs[k].data, (uint8, uint256, uint256, uint16, bytes32));
            if (
                n != askNo || amt != amount || cap != p.cap || rate != p.rate
                    || logs[k].topics[2] != bytes32(p.operatorId) || logs[k].topics[3] != bytes32(p.customerId)
            ) releaseEventMismatch++;
        }
        if (seen != 1) releaseEventMismatch++;
    }

    function _tryExit(bytes32 id, uint8 kind) internal returns (bool expected, bool ok) {
        address caller;
        uint8 money;
        bytes memory data;
        (caller, expected, money, data) = _plan(id, kind);
        JobVault.Job memory j = vault.getJob(id);
        (, uint128 r,) = vault.advances(id);
        Rec memory before = _rec(j.operatorId, j.customerId);
        uint256 t0 = usdt.transferCount();
        vm.prank(caller);
        (ok,) = address(vault).call(data);
        if (ok) {
            oks[exitNames[kind]]++;
            _track(id, t0, money);
            if (money == SETTLE) _checkSettle(before, j, r, kind == ACCEPT);
            else if (money == BACK) _checkRefund(before, j, r);
        }
        if (ok != expected) exitMismatch++;
    }

    /// Who takes this exit, whether it must succeed (from the job's state alone: no exit
    /// depends on the pause or the registry), what it moves, and the calldata.
    function _plan(bytes32 id, uint8 kind)
        internal
        view
        returns (address caller, bool expected, uint8 money, bytes memory data)
    {
        JobVault.Job memory j = vault.getJob(id);
        JobVault.JobStatus s = j.status;
        bool delivered = s == JobVault.JobStatus.Delivered;
        bool working = s == JobVault.JobStatus.Funded || s == JobVault.JobStatus.InProgress;
        bool late = block.timestamp >= j.deadline;
        bool disputed = vault.disputed(id);
        bool reviewOver = block.timestamp >= uint256(vault.deliveredAt(id)) + vault.REVIEW_PERIOD();
        money = NONE;
        if (kind == ACCEPT) {
            (caller, expected, money) = (j.customer, delivered, SETTLE);
            data = abi.encodeCall(JobVault.acceptDelivery, (id));
        } else if (kind == FINALIZE) {
            (caller, expected, money) = (_sender(j.operator), delivered && !disputed && reviewOver, SETTLE);
            data = abi.encodeCall(JobVault.finalizeDelivery, (id));
        } else if (kind == DISPUTE) {
            (caller, expected) = (j.customer, delivered && !disputed && !reviewOver);
            data = abi.encodeCall(JobVault.dispute, (id));
        } else if (kind == RESOLVE_REFUND || kind == RESOLVE_SETTLE) {
            (caller, expected, money) = (SAFE, delivered && disputed, kind == RESOLVE_REFUND ? BACK : SETTLE);
            data = abi.encodeCall(JobVault.resolveDispute, (id, kind == RESOLVE_REFUND));
        } else if (kind == REFUND_OP) {
            (caller, expected, money) = (_sender(j.operator), j.operator != address(0) && (working || delivered), BACK);
            data = abi.encodeCall(JobVault.refund, (id));
        } else if (kind == REFUND_CUST || kind == REFUND_SAFE) {
            (caller, expected, money) = (kind == REFUND_CUST ? j.customer : SAFE, late && working, BACK);
            // A15: the customer may also refund an idle claim (posted, still Funded, nothing
            // released) once CLAIM_START_GRACE has passed since the claim.
            if (kind == REFUND_CUST && s == JobVault.JobStatus.Funded && _idleClaim(id)) expected = true;
            data = abi.encodeCall(JobVault.refund, (id));
        } else if (kind <= CANCEL_SAFE) {
            caller = kind == CANCEL_CUST ? j.customer : (kind == CANCEL_OP ? _sender(j.operator) : SAFE);
            expected = s == JobVault.JobStatus.Created;
            data = abi.encodeCall(JobVault.cancel, (id));
        } else {
            caller = kind == CANCEL_POSTED_CUST ? j.customer : SAFE;
            expected = s == JobVault.JobStatus.Posted && (kind == CANCEL_POSTED_CUST || late);
            money = BACK;
            data = abi.encodeCall(JobVault.cancelPosted, (id));
        }
    }

    /// A posted job with nothing released whose claim is at least CLAIM_START_GRACE old (the
    /// caller checks that it is still Funded).
    function _idleClaim(bytes32 id) internal view returns (bool) {
        if (!vault.posted(id)) return false;
        (, uint128 rel,) = vault.advances(id);
        return rel == 0 && block.timestamp >= uint256(vault.claimedAt(id)) + vault.CLAIM_START_GRACE();
    }

    function _rec(uint256 op, uint256 cu) internal view returns (Rec memory r) {
        r.accepted = vault.acceptedJobs(op);
        r.repaid = vault.repaidJobs(op);
        r.settled = vault.settledJobs(op);
        r.writtenOff = vault.writtenOffJobs(op);
        r.penalties = vault.penaltyJobs(op);
        r.lost = vault.writtenOffPrincipal(op);
        r.pair = vault.pairCredited(op, cu);
        r.granted = vault.creditsGranted(cu);
        r.custWriteOffs = vault.customerSideWriteOffJobs(cu);
        r.custLost = vault.customerSideWriteOffPrincipal(cu);
        r.totalLost = vault.totalWrittenOff();
    }

    /// Credit only on the customer's own acceptance of a release of at least 1 USDT, once per
    /// pair, at most 3 per customer ID. Every settlement counts; nothing is written off.
    function _checkSettle(Rec memory b, JobVault.Job memory j, uint256 r, bool explicitAcceptance) internal {
        Rec memory a = _rec(j.operatorId, j.customerId);
        bool eligible = explicitAcceptance && r >= ONE && b.pair < 1;
        uint256 c = eligible && b.granted < 3 ? 1 : 0;
        if (eligible && b.granted >= 3) oks["creditCapHit"]++;
        if (c == 1) oks["creditGranted"]++;
        if (a.accepted != b.accepted + c || a.pair != b.pair + c || a.granted != b.granted + c) recordMismatch++;
        if (a.repaid != b.repaid + (r > 0 ? 1 : 0) || a.settled != b.settled + 1) recordMismatch++;
        if (a.writtenOff != b.writtenOff || a.penalties != b.penalties || a.lost != b.lost) recordMismatch++;
        if (a.custWriteOffs != b.custWriteOffs || a.custLost != b.custLost || a.totalLost != b.totalLost) {
            recordMismatch++;
        }
    }

    /// A3: every write-off counts in writtenOffJobs and the lost principal; only one of at
    /// least 1 USDT counts in penaltyJobs. The customer side is recorded either way.
    function _checkRefund(Rec memory b, JobVault.Job memory j, uint256 r) internal {
        Rec memory a = _rec(j.operatorId, j.customerId);
        uint256 w = r > 0 ? 1 : 0;
        uint256 pen = r >= ONE ? 1 : 0;
        if (pen == 1) oks["penaltyWriteOff"]++;
        else if (w == 1) oks["smallWriteOff"]++;
        if (a.writtenOff != b.writtenOff + w || a.penalties != b.penalties + pen || a.lost != b.lost + r) {
            recordMismatch++;
        }
        if (a.custWriteOffs != b.custWriteOffs + w || a.custLost != b.custLost + r || a.totalLost != b.totalLost + r) {
            recordMismatch++;
        }
        if (
            a.accepted != b.accepted || a.repaid != b.repaid || a.settled != b.settled || a.pair != b.pair
                || a.granted != b.granted
        ) recordMismatch++;
    }

    /// Paused or with the registry down, an ask and a release are refused.
    function _stressedNewRisk(bytes32 id, bool paused) internal {
        oks["try.stressedNewRisk"]++;
        JobVault.Job memory j = vault.getJob(id);
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        uint256 cap = j.operatorId == 0 ? 0 : refCap(id);
        vm.prank(_sender(j.operator));
        (bool okAsk, bytes memory errAsk) =
            address(vault).call(abi.encodeCall(JobVault.requestAdvance, (id, cap < MIN ? MIN : cap, bytes32(0))));
        uint256 amount = openAsk == 0 ? MIN : uint256(openAsk);
        vm.prank(j.customer);
        (bool okRel, bytes memory errRel) =
            address(vault).call(abi.encodeCall(JobVault.releaseAdvance, (id, asks, amount, bytes32(0))));
        if (okAsk || okRel) stressedNewRisk++;
        bytes4 askWant = paused ? JobVault.EnforcedPause.selector : AgentIdGate.RegistryUnavailable.selector;
        if (bytes4(errAsk) != askWant) stressedWrongError++;
        if (paused && bytes4(errRel) != JobVault.EnforcedPause.selector) stressedWrongError++;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Predicates: must this call succeed? Written from section 5 and section 19.
    // ─────────────────────────────────────────────────────────────────────

    function _askOk(bytes32 id, address caller, uint256 amount) internal view returns (bool) {
        JobVault.Job memory j = vault.getJob(id);
        uint256 callerId = _liveId(caller);
        if (vault.paused() || callerId == 0 || j.customer == address(0)) return false;
        if (caller != j.operator || callerId != j.operatorId) return false;
        uint256 c = _liveId(j.customer);
        if (c == 0 || c != j.customerId || !_inWindow(j)) return false;
        (, uint128 released, uint8 asks) = vault.advances(id);
        if (released != 0 || asks >= 3) return false;
        return amount >= MIN && amount <= refCap(id);
    }

    function _declineOk(bytes32 id, address caller, uint8 askNo, uint256 suggested) internal view returns (bool) {
        JobVault.Job memory j = vault.getJob(id);
        if (j.customer == address(0) || caller != j.customer) return false;
        if (j.status != JobVault.JobStatus.Funded && j.status != JobVault.JobStatus.InProgress) return false;
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        if (openAsk == 0 || askNo != asks) return false;
        return suggested == 0 || (suggested >= MIN && suggested < openAsk);
    }

    function _releaseOk(bytes32 id, address caller, uint8 askNo, uint256 amount) internal view returns (bool) {
        JobVault.Job memory j = vault.getJob(id);
        if (vault.paused() || j.customer == address(0) || caller != j.customer || !_inWindow(j)) return false;
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        if (openAsk == 0 || askNo != asks || amount > openAsk || amount < refMinRelease(openAsk)) return false;
        uint256 c = _liveId(j.customer);
        uint256 o = _liveId(j.operator);
        if (c == 0 || c != j.customerId || o == 0 || o != j.operatorId) return false;
        return amount <= refCap(id);
    }

    /// A5: releasable never reverts, and its terms, blockers and release range match the model.
    function _checkQuote(bytes32 id) internal {
        JobVault.AdvanceQuote memory q = vault.releasable(id);
        JobVault.Job memory j = vault.getJob(id);
        (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
        if (q.asks != asks || q.openAsk != openAsk || q.released != released) quoteMismatch++;
        bool window = j.customer != address(0)
            && (j.status == JobVault.JobStatus.Funded || j.status == JobVault.JobStatus.InProgress);
        uint256 cap = window ? refCap(id) : 0;
        (uint8 askB, uint8 relB) = _blockers(j, cap, openAsk, released, asks);
        if (q.askBlocker != askB || q.releaseBlocker != relB) quoteMismatch++;
        if (!_quoteTermsOk(q, j, window, cap)) quoteMismatch++;
        uint256 minR = relB == 0 ? refMinRelease(openAsk) : 0;
        uint256 maxR = relB == 0 ? (openAsk < cap ? openAsk : cap) : 0;
        if (q.minRelease != minR || q.maxRelease != maxR) quoteMismatch++;
    }

    function _quoteTermsOk(JobVault.AdvanceQuote memory q, JobVault.Job memory j, bool window, uint256 cap)
        internal
        view
        returns (bool)
    {
        if (!window) return q.cap == 0 && q.rateBps == 0 && q.byRate == 0 && q.headroom == 0 && q.budget == 0;
        uint256 rate = refRate(j.operatorId);
        return q.cap == cap && q.rateBps == rate && q.byRate == j.customerPayment * rate / 10_000
            && q.headroom == refHeadroom(j.operatorId) && q.budget == j.maxOperatingBudget;
    }

    function _blockers(JobVault.Job memory j, uint256 cap, uint256 openAsk, uint256 released, uint8 asks)
        internal
        view
        returns (uint8 askB, uint8 relB)
    {
        if (j.customer == address(0)) return (1, 1);
        if (j.status != JobVault.JobStatus.Funded && j.status != JobVault.JobStatus.InProgress) return (2, 2);
        if (block.timestamp >= j.deadline) return (3, 3);
        if (released != 0) return (4, 4);
        bool paused = vault.paused();
        if (asks >= 3) askB = 5;
        else if (paused) askB = 6;
        else if (cap < MIN) askB = 7;
        if (paused) relB = 6;
        else if (openAsk == 0) relB = 8;
        else if ((openAsk < cap ? openAsk : cap) < refMinRelease(openAsk)) relB = 9;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Plumbing
    // ─────────────────────────────────────────────────────────────────────

    function _createJob(address op, address cu, uint256 pay, uint256 budget, uint64 deadline)
        internal
        returns (bytes32 id)
    {
        bool noId = _liveId(op) == 0 || _liveId(cu) == 0;
        vm.prank(op);
        try vault.createJob(bytes32(++nonce), cu, op, pay, budget, TERMS, deadline) returns (bytes32 created) {
            id = created;
            jobIds.push(id);
            oks["createJob"]++;
            if (noId) noIdMoves++;
        } catch {}
    }

    function _fund(bytes32 id, uint256 mode) internal returns (bool ok) {
        JobVault.Job memory j = vault.getJob(id);
        uint256 allow = _allowance(j.customerPayment, mode);
        if (allow != j.customerPayment) oks["try.inexactAllowance"]++;
        _mint(j.customer, j.customerPayment);
        vm.prank(j.customer);
        usdt.approve(address(vault), allow);
        bool noId = _liveId(j.customer) == 0 || _liveId(j.operator) == 0;
        uint256 t0 = usdt.transferCount();
        vm.prank(j.customer);
        try vault.fund(id) {
            ok = true;
        } catch {}
        if (ok) {
            _track(id, t0, IN);
            oks["fund"]++;
            if (allow != j.customerPayment) inexactFunding++;
            if (usdt.allowance(j.customer, address(vault)) != 0) allowanceLeft++;
            if (noId) noIdMoves++;
        } else {
            vm.prank(j.customer);
            usdt.approve(address(vault), 0);
        }
    }

    function _post(address cu, uint256 pay, uint256 budget, uint64 deadline, uint256 mode)
        internal
        returns (bytes32 id)
    {
        uint256 allow = _allowance(pay, mode);
        if (allow != pay) oks["try.inexactAllowance"]++;
        if (cu != NO_ID) _mint(cu, pay);
        vm.prank(cu);
        usdt.approve(address(vault), allow);
        bool noId = _liveId(cu) == 0;
        uint256 t0 = usdt.transferCount();
        vm.prank(cu);
        try vault.postJob(bytes32(++nonce), pay, budget, TERMS, deadline) returns (bytes32 created) {
            id = created;
            jobIds.push(id);
            _track(id, t0, IN);
            oks["postJob"]++;
            if (allow != pay) inexactFunding++;
            if (usdt.allowance(cu, address(vault)) != 0) allowanceLeft++;
            if (noId) noIdMoves++;
        } catch {
            vm.prank(cu);
            usdt.approve(address(vault), 0);
        }
    }

    function _claim(bytes32 id, address caller) internal returns (bool ok) {
        bool noId = _liveId(caller) == 0;
        vm.prank(caller);
        try vault.claimJob(id, TERMS) {
            ok = true;
            oks["claimJob"]++;
            if (noId) noIdMoves++;
        } catch {}
    }

    function _start(bytes32 id) internal {
        JobVault.Job memory j = vault.getJob(id);
        bool expected = j.operator != address(0) && j.status == JobVault.JobStatus.Funded;
        bool ok;
        vm.prank(_sender(j.operator));
        try vault.startWork(id) {
            ok = true;
            oks["startWork"]++;
        } catch {}
        if (ok != expected) lifecycleMismatch++;
    }

    /// A2: delivery closes at the deadline.
    function _deliver(bytes32 id) internal {
        JobVault.Job memory j = vault.getJob(id);
        bool late = block.timestamp >= j.deadline;
        bool expected = j.operator != address(0) && j.status == JobVault.JobStatus.InProgress && !late;
        bool hadAsk = _openAsk(id) != 0;
        bool ok;
        vm.prank(_sender(j.operator));
        try vault.submitDelivery(id, keccak256(abi.encode("delivery", id))) {
            ok = true;
            oks["submitDelivery"]++;
            if (late) lateDeliveries++;
            if (hadAsk) oks["lapsedAtDelivery"]++;
        } catch {}
        if (ok != expected) lifecycleMismatch++;
    }

    /// Attribute every token movement since `from` to this job, and flag any that goes to or
    /// comes from the wrong party.
    function _track(bytes32 id, uint256 from, uint8 kind) internal {
        JobVault.Job memory j = vault.getJob(id);
        uint256 n = usdt.transferCount();
        for (uint256 k = from; k < n; ++k) {
            (address src, address dst, uint256 amt) = usdt.transferLog(k);
            if (src == address(vault)) {
                if (kind == RELEASE && dst == j.operator) paidRelease[id] += amt;
                else if (kind == SETTLE && dst == j.operator) paidNet[id] += amt;
                else if (kind == BACK && dst == j.customer) paidBack[id] += amt;
                else badPayee++;
            } else if (dst == address(vault)) {
                if (kind == IN && src == j.customer) fundedIn[id] += amt;
                else badPayer++;
            }
        }
    }

    function _allowance(uint256 pay, uint256 mode) internal pure returns (uint256) {
        uint256 m = mode % 8;
        if (m == 5) return pay - 1;
        if (m == 6) return pay + 1;
        if (m == 7) return type(uint256).max;
        return pay;
    }

    function _mint(address to, uint256 amt) internal {
        usdt.mint(to, amt);
        ghostMinted += amt;
    }

    function _job(uint256 i) internal view returns (bytes32 id, bool ok) {
        if (jobIds.length == 0) return (bytes32(0), false);
        return (jobIds[i % jobIds.length], true);
    }

    function _operator(uint256 o) internal view returns (address) {
        return holders[o % 4];
    }

    /// Mostly a customer; one time in five an operator takes the customer seat.
    function _customer(uint256 c) internal view returns (address) {
        uint256 k = c % 5;
        return k < 3 ? holders[4 + k] : holders[(c / 5) % 4];
    }

    /// The Safe, the wallet with no Agent ID, or a holder that is not a party to the job.
    function _stranger(JobVault.Job memory j, uint256 s) internal view returns (address a) {
        uint256 k = s % 3;
        if (k == 0) return SAFE;
        if (k == 1) return NO_ID;
        for (uint256 t; t < 7; ++t) {
            a = holders[(s / 3 + t) % 7];
            if (a != j.customer && a != j.operator) return a;
        }
    }

    /// A posted job has no operator until it is claimed; the no-ID wallet stands in.
    function _sender(address a) internal pure returns (address) {
        return a == address(0) ? NO_ID : a;
    }

    function _liveId(address a) internal view returns (uint256) {
        string memory hd = registry.handleOf(a);
        return bytes(hd).length == 0 ? 0 : uint256(keccak256(bytes(hd)));
    }

    function _openAsk(bytes32 id) internal view returns (uint256) {
        (uint128 o,,) = vault.advances(id);
        return o;
    }

    function _capOrMin(bytes32 id) internal view returns (uint256) {
        uint256 cap = refCap(id);
        return cap < MIN ? MIN : cap;
    }

    function _inWindow(JobVault.Job memory j) internal view returns (bool) {
        return (j.status == JobVault.JobStatus.Funded || j.status == JobVault.JobStatus.InProgress)
            && block.timestamp < j.deadline;
    }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 100
/// forge-config: default.invariant.show-metrics = true
contract InvariantsTest is Base {
    JobVaultHandler h;

    address constant OP4 = address(0x0904); // "gina": a fourth operator, so one customer can try a fourth credit
    uint32 constant SEEDED_CREDITS = 10; // bob starts at the 85% rate, so the 85% bound is reached
    uint256 bobId;
    uint256[8] ids; // alice, bob, erin, gina, carol, dave, frank, someone-else

    function setUp() public override {
        super.setUp();
        registry.setHandle(OP4, "gina");
        bobId = _id("bob");
        vault.setHistory(bobId, SEEDED_CREDITS, 0, 0);

        h = new JobVaultHandler(vault, usdt, registry);
        for (uint256 k; k < 8; ++k) ids[k] = h.idAt(k);

        bytes4[] memory s = new bytes4[](24);
        s[0] = JobVaultHandler.createAndFund.selector;
        s[1] = JobVaultHandler.fund.selector;
        s[2] = JobVaultHandler.postJobFor.selector;
        s[3] = JobVaultHandler.claim.selector;
        s[4] = JobVaultHandler.ask.selector;
        s[5] = JobVaultHandler.decline.selector;
        s[6] = JobVaultHandler.release.selector;
        s[7] = JobVaultHandler.negotiate.selector;
        s[8] = JobVaultHandler.startAndDeliver.selector;
        s[9] = JobVaultHandler.accept.selector;
        s[10] = JobVaultHandler.finalize.selector;
        s[11] = JobVaultHandler.disputeAndResolve.selector;
        s[12] = JobVaultHandler.refund.selector;
        s[13] = JobVaultHandler.cancel.selector;
        s[14] = JobVaultHandler.cancelPosted.selector;
        s[15] = JobVaultHandler.fullCycle.selector;
        s[16] = JobVaultHandler.postedCycle.selector;
        s[17] = JobVaultHandler.flipIdentity.selector;
        s[18] = JobVaultHandler.stressedExit.selector;
        s[19] = JobVaultHandler.donate.selector;
        s[20] = JobVaultHandler.warp.selector;
        s[21] = JobVaultHandler.warpToEdge.selector;
        s[22] = JobVaultHandler.resolve.selector;
        s[23] = JobVaultHandler.creditRound.selector;
        targetContract(address(h));
        targetSelector(FuzzSelector({addr: address(h), selectors: s}));
    }

    // ─────────────────────────────────────────────────────────────────────
    // A fixed sequence through the handler
    // ─────────────────────────────────────────────────────────────────────

    /// Proves the handler's paths really move money and reach every rule: releases settled
    /// with and without credit, a customer's three-credit limit, write-offs with and without a
    /// penalty, every exit and a decline while the vault is stopped, posted jobs and the claim
    /// limit, exact allowances, an identity change between ask and release, and a donation.
    /// The fuzzed runs then explore around it.
    function test_handlerExercisesMoneyPaths() public {
        // Carol accepts a release of at least 1 from each of four operators: three credits,
        // then her limit of three stops the fourth.
        h.fullCycle(0, 0, 3e18, 28, 0, 1.5e18, 1e18); // 0 alice: ask 1.50, decline suggesting 1.00, re-ask 1.00, release, accept
        h.fullCycle(1, 0, 3e18, 0, 0, 2e18, 0); //       1 bob (85%): ask 2.00, release, accept
        h.fullCycle(2, 0, 3e18, 0, 0, 1.5e18, 0); //     2 erin
        h.fullCycle(3, 0, 3e18, 0, 0, 1.5e18, 0); //     3 gina: accepted, no credit
        assertEq(vault.creditsGranted(_id("carol")), 3);
        assertEq(vault.acceptedJobs(_id("alice")), 1);
        assertEq(vault.acceptedJobs(bobId), SEEDED_CREDITS + 1);
        assertEq(vault.acceptedJobs(_id("erin")), 1);
        assertEq(vault.acceptedJobs(_id("gina")), 0);
        assertEq(vault.repaidJobs(_id("gina")), 1);
        assertEq(h.oks("creditCapHit"), 1);
        assertEq(h.oks("declineSuggest"), 1);
        assertEq(h.oks("reask"), 1);
        assertEq(_released(h.jobIds(1)), 2e18);

        // Write-offs: a partial release of 1.20 refunded by the operator (a penalty), and a
        // partial release of 0.60 refunded by a ruling (no penalty, headroom lost).
        h.fullCycle(2, 1, 3e18, 512, 4, 1.5e18, 1.2e18); // 4 erin with dave
        h.fullCycle(3, 2, 3e18, 512, 5, 1.5e18, 0.6e18); // 5 gina with frank
        assertEq(_released(h.jobIds(4)), 1.2e18);
        assertEq(_released(h.jobIds(5)), 0.6e18);
        assertEq(vault.penaltyJobs(_id("erin")), 1);
        assertEq(vault.writtenOffJobs(_id("gina")), 1);
        assertEq(vault.penaltyJobs(_id("gina")), 0);
        assertEq(vault.writtenOffPrincipal(_id("gina")), 0.6e18);
        assertEq(vault.advanceRate(_id("gina")), 5000);

        // Settlements with no credit, and a timeout refund of a job never delivered.
        h.fullCycle(0, 1, 3e18, 0, 6, 1e18, 0); // 6 alice with dave: dispute, settle ruling
        h.fullCycle(1, 2, 3e18, 0, 3, 1e18, 0); // 7 bob with frank: finalize after the review period
        h.fullCycle(0, 2, 3e18, 0, 7, 1e18, 0); // 8 alice with frank: the customer refunds at the deadline
        assertEq(vault.acceptedJobs(_id("alice")), 1);
        assertEq(vault.penaltyJobs(_id("alice")), 1);
        assertEq(uint8(vault.jobStatus(h.jobIds(8))), uint8(JobVault.JobStatus.Refunded));

        // Moves that must fail: an over-cap ask, an ask by the customer, a release against a
        // replaced ask, releases by the operator, the Safe, the no-ID wallet and a stranger, a
        // stale ask number and a release under the minimum. Then the real release.
        h.fullCycle(1, 1, 3e18, 1 | 2 | 16 | 32 | 64 | 128, 0, 1e18, 0); // 9 bob with dave
        assertGt(_released(h.jobIds(9)), 0);
        assertEq(h.oks("try.wrongCallerRelease"), 1);

        // Stopped vault. A decline while paused with the registry down; then a release, a
        // dispute while stopped and a refund ruling while paused.
        h.createAndFund(0, 0, 3e18, 3e18, 1 days, 0); // 10 alice with carol
        h.ask(10, 0, 0);
        h.stressedExit(10, 13, 0);
        h.ask(10, 0, 0);
        h.release(10, 0, 0);
        h.startAndDeliver(10, 1);
        h.stressedExit(10, 2, 0);
        h.stressedExit(10, 3, 1);
        assertEq(uint8(vault.jobStatus(h.jobIds(10))), uint8(JobVault.JobStatus.Refunded));

        // Finalize with the registry down, at the exact end of the review period.
        h.createAndFund(3, 1, 3e18, 3e18, 1 days, 0); // 11 gina with dave
        h.negotiate(11, 0, 1e18, 0);
        h.startAndDeliver(11, 1);
        h.warpToEdge(11, 3);
        h.stressedExit(11, 1, 2);
        // The operator's refund while stopped writes the release off.
        h.createAndFund(1, 2, 3e18, 3e18, 1 days, 0); // 12 bob with frank
        h.negotiate(12, 0, 1e18, 0);
        h.stressedExit(12, 5, 0);
        // cancel, cancelPosted and accept while stopped.
        h.createAndFund(0, 1, 3e18, 3e18, 1 days, 14); // 13 left unfunded
        h.stressedExit(13, 8, 0);
        h.postJobFor(0, 3e18, 3e18, 1 days, 0); // 14 carol posts
        h.stressedExit(14, 11, 0);
        h.createAndFund(1, 1, 3e18, 3e18, 1 days, 0); // 15 bob with dave
        h.startAndDeliver(15, 1);
        h.stressedExit(15, 0, 0);
        // The Safe's timeout refund while stopped.
        h.createAndFund(2, 1, 3e18, 3e18, 1 days, 0); // 16 erin with dave
        h.warpToEdge(16, 1);
        h.stressedExit(16, 7, 0);
        assertEq(h.stressedOks(13), 1); // declineAdvance
        assertEq(h.stressedOks(2), 1); // dispute
        assertEq(h.stressedOks(3), 1); // refund ruling
        assertEq(h.stressedOks(1), 1); // finalize
        assertEq(h.stressedOks(5), 1); // operator refund
        assertEq(h.stressedOks(8), 1); // cancel
        assertEq(h.stressedOks(11), 1); // cancelPosted
        assertEq(h.stressedOks(0), 1); // accept
        assertEq(h.stressedOks(7), 1); // the Safe's timeout refund
        assertEq(h.oks("try.stressedNewRisk"), 9);

        // Posted jobs: claimed and settled; claimed and left live, so the claim limit binds.
        h.postedCycle(0, 1, 3e18, 0, 0, 1e18, 0); // 17 dave posts, alice claims
        h.postedCycle(0, 2, 3e18, 0, 3, 1e18, 0); // 18 frank posts, alice claims, left live
        h.postJobFor(1, 3e18, 3e18, 1 days, 0); // 19 dave posts
        h.claim(19, 0); // alice: refused, one claim at a time
        h.claim(19, 5); // the no-ID wallet: refused
        h.claim(19, 1); // bob
        assertEq(vault.activeClaims(_id("alice")), 1);
        assertEq(vault.activeClaims(bobId), 1);
        assertEq(h.oks("claimJob"), 3);

        // Exact allowance: unlimited, one over and one short are refused; exact funds.
        h.createAndFund(2, 0, 3e18, 3e18, 1 days, 35); // 20 erin with carol, unlimited allowance
        h.fund(20, 6);
        h.fund(20, 5);
        assertEq(uint8(vault.jobStatus(h.jobIds(20))), uint8(JobVault.JobStatus.Created));
        h.fund(20, 0);
        assertEq(uint8(vault.jobStatus(h.jobIds(20))), uint8(JobVault.JobStatus.Funded));

        // Bob's handle changes between the ask and the release: refused until it is back.
        h.createAndFund(1, 1, 3e18, 3e18, 1 days, 0); // 21 bob with dave
        h.ask(21, 0, 0);
        h.flipIdentity(1, 2);
        h.release(21, 0, 0);
        assertEq(_released(h.jobIds(21)), 0);
        h.flipIdentity(1, 0);
        h.release(21, 0, 0);
        assertGt(_released(h.jobIds(21)), 0);

        // A donation: the vault holds more than it owes, and its books still match exactly.
        h.donate(1e18);
        assertEq(usdt.balanceOf(address(vault)), vault.totalEscrowed() + 1e18);

        // The remaining exits while stopped: a settle ruling, the customer's timeout refund,
        // cancel by the operator and by the Safe, and the Safe's cancelPosted after the deadline.
        h.createAndFund(1, 2, 3e18, 3e18, 1 days, 0); // 22 bob with frank
        h.startAndDeliver(22, 1);
        h.stressedExit(22, 2, 2);
        h.stressedExit(22, 4, 0);
        h.createAndFund(0, 1, 3e18, 3e18, 1 days, 14); // 23 left unfunded
        h.stressedExit(23, 9, 1);
        h.createAndFund(0, 2, 3e18, 3e18, 1 days, 14); // 24 left unfunded
        h.stressedExit(24, 10, 2);
        h.createAndFund(2, 2, 3e18, 3e18, 1 days, 0); // 25 erin with frank
        h.postJobFor(1, 3e18, 3e18, 1 days, 0); // 26 dave posts
        h.warpToEdge(26, 1);
        h.stressedExit(25, 6, 1);
        h.stressedExit(26, 12, 0);
        for (uint256 k; k <= h.N_EXITS(); ++k) assertGt(h.stressedOks(k), 0, "every exit and a decline, while stopped");
        assertEq(usdt.balanceOf(address(vault)), vault.totalEscrowed() + 1e18);

        assertGt(vault.totalWrittenOff(), 0);
        assertGt(h.oks("releasePartial"), 0);
        assertGt(h.oks("penaltyWriteOff"), 0);
        assertGt(h.oks("smallWriteOff"), 0);

        _checkAll();
        _summary();
    }

    function _checkAll() internal view {
        invariant_vaultHoldsLiveEscrow();
        invariant_outstandingMatchesReleases();
        invariant_idNeverExceedsItsLimit();
        invariant_creditCurvesFollowTheFormulas();
        invariant_writeOffsBalance();
        invariant_releaseWithinCap();
        invariant_onlyCustomerReleases();
        invariant_askBounds();
        invariant_creditBounds();
        invariant_conservationPerJob();
        invariant_noValueCreated();
        invariant_claimsMatchLivePostedJobs();
        invariant_gateHolds();
        invariant_exactAllowanceOnly();
        invariant_deliveryClosesAtTheDeadline();
        invariant_stressedExitsStayOpen();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Invariants (section 10, as amended by section 19)
    // ─────────────────────────────────────────────────────────────────────

    /// 1. The vault holds at least what it owes, totalEscrowed is exactly the live
    ///    liabilities (price minus release over Posted, Funded, InProgress and Delivered
    ///    jobs), and the only surplus is what was sent to it directly.
    function invariant_vaultHoldsLiveEscrow() public view {
        uint256 live;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            if (_isLive(j.status)) live += j.customerPayment - _released(id);
        }
        uint256 bal = usdt.balanceOf(address(vault));
        assertEq(vault.totalEscrowed(), live, "totalEscrowed == live liabilities");
        assertGe(bal, vault.totalEscrowed(), "balance >= totalEscrowed");
        assertEq(bal, vault.totalEscrowed() + h.ghostDonated(), "the surplus is exactly the donations");
    }

    /// 2. totalOutstanding == the sum of idOutstanding == the releases on live jobs, and per
    ///    Agent ID, idOutstanding is that ID's live releases.
    function invariant_outstandingMatchesReleases() public view {
        uint256[8] memory per;
        uint256 sum;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            uint256 r = _released(id);
            if (j.status == JobVault.JobStatus.Posted) assertEq(r, 0, "no release on a posted job");
            if (!_isLive(j.status) || r == 0) continue;
            uint256 k = _idx(j.operatorId);
            assertLt(k, 8, "operator ID outside the known set");
            per[k] += r;
            sum += r;
        }
        assertEq(vault.totalOutstanding(), sum, "totalOutstanding == live releases");
        uint256 ids_;
        for (uint256 k; k < 8; ++k) {
            assertEq(vault.idOutstanding(ids[k]), per[k], "idOutstanding == the ID's live releases");
            ids_ += vault.idOutstanding(ids[k]);
        }
        assertEq(ids_, sum, "sum of idOutstanding == totalOutstanding");
    }

    /// 3. No Agent ID ever has more released and lost than its limit.
    function invariant_idNeverExceedsItsLimit() public view {
        for (uint256 k; k < 8; ++k) {
            uint256 id = ids[k];
            assertLe(vault.idOutstanding(id) + vault.writtenOffPrincipal(id), vault.idLimit(id), "over the ID's limit");
        }
    }

    /// The rate, limit and headroom follow the formulas (A4), and creditOf reports them for
    /// the account's current Agent ID; Credit.writeOffs counts every write-off (A3).
    function invariant_creditCurvesFollowTheFormulas() public view {
        for (uint256 k; k < 8; ++k) {
            uint256 id = ids[k];
            assertEq(vault.advanceRate(id), h.refRate(id), "rate formula");
            assertEq(vault.idLimit(id), h.refLimit(id), "limit formula");
            assertEq(vault.idHeadroom(id), h.refHeadroom(id), "headroom formula");
        }
        for (uint256 k; k < 7; ++k) {
            address a = h.holders(k);
            JobVault.Credit memory c = vault.creditOf(a);
            string memory hd = registry.handleOf(a);
            if (bytes(hd).length == 0) {
                assertEq(c.agentId, 0, "no Agent ID, no credit record");
                continue;
            }
            uint256 id = uint256(keccak256(bytes(hd)));
            assertEq(c.agentId, id);
            assertEq(c.rateBps, vault.advanceRate(id));
            assertEq(c.grossLimit, vault.idLimit(id));
            assertEq(c.headroom, vault.idHeadroom(id));
            assertEq(c.creditedRepayments, vault.acceptedJobs(id));
            assertEq(c.writeOffs, vault.writtenOffJobs(id));
            assertEq(c.outstanding, vault.idOutstanding(id));
            assertEq(c.lostPrincipal, vault.writtenOffPrincipal(id));
        }
        assertEq(vault.creditOf(h.NO_ID()).agentId, 0);
    }

    /// 4. Per Agent ID and in total: the written-off principal on both sides equals the
    ///    releases on refunded jobs; writtenOffJobs and customerSideWriteOffJobs count every
    ///    such job; penaltyJobs counts only those with a release of at least 1 USDT (A3).
    function invariant_writeOffsBalance() public view {
        uint256[8] memory lost;
        uint256[8] memory jobsW;
        uint256[8] memory pens;
        uint256[8] memory custLost;
        uint256[8] memory custJobs;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            uint256 r = _released(id);
            if (j.status != JobVault.JobStatus.Refunded || r == 0) continue;
            uint256 o = _idx(j.operatorId);
            uint256 c = _idx(j.customerId);
            lost[o] += r;
            jobsW[o] += 1;
            if (r >= 1e18) pens[o] += 1;
            custLost[c] += r;
            custJobs[c] += 1;
        }
        uint256 total;
        uint256 custTotal;
        for (uint256 k; k < 8; ++k) {
            uint256 id = ids[k];
            assertEq(vault.writtenOffPrincipal(id), lost[k], "writtenOffPrincipal == the ID's refunded releases");
            assertEq(vault.writtenOffJobs(id), jobsW[k], "writtenOffJobs counts every write-off");
            assertEq(vault.penaltyJobs(id), pens[k], "penaltyJobs counts write-offs of 1 USDT or more");
            assertEq(vault.customerSideWriteOffPrincipal(id), custLost[k], "customer-side principal");
            assertEq(vault.customerSideWriteOffJobs(id), custJobs[k], "customer-side write-off count");
            total += vault.writtenOffPrincipal(id);
            custTotal += vault.customerSideWriteOffPrincipal(id);
        }
        assertEq(vault.totalWrittenOff(), total, "totalWrittenOff == sum of writtenOffPrincipal");
        assertEq(custTotal, total, "both sides record the same principal");
    }

    /// 5. Every release was within [max(0.10, ceil(25% of the ask)), min(ask, cap just
    ///    before)], at most 85% of the price and at most the budget; the event carried that
    ///    cap (A6); no ask over the cap got through; releasable matched the model (A5).
    function invariant_releaseWithinCap() public view {
        assertEq(h.capViolations(), 0, "release outside its bounds");
        assertEq(h.overCapAsks(), 0, "ask over the cap or under the minimum");
        assertEq(h.releaseEventMismatch(), 0, "AdvanceReleased cap is not the cap before the release");
        assertEq(h.quoteMismatch(), 0, "releasable disagrees with the model");
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            uint256 r = _released(id);
            if (r == 0) continue;
            JobVault.Job memory j = vault.getJob(id);
            assertGe(r, vault.MIN_ADVANCE());
            assertLe(r, j.customerPayment * 8500 / 10_000, "release over 85% of the price");
            assertLe(r, j.maxOperatingBudget, "release over the budget");
        }
    }

    /// 6. Only the customer ever releases. Tokens leave the vault only to that job's operator
    ///    (release, settlement) or customer (refund, cancelPosted). The Safe never receives any.
    function invariant_onlyCustomerReleases() public view {
        assertEq(h.wrongCallerReleases(), 0, "a release by someone other than the customer");
        assertEq(h.badPayee(), 0, "tokens left the vault to the wrong party");
        assertEq(h.badPayer(), 0, "tokens entered the vault from the wrong party");
        assertEq(usdt.balanceOf(SAFE), 0, "the Safe received tokens");
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            assertEq(h.paidRelease(id), _released(id), "paid early == released");
        }
    }

    /// 7. At most 3 asks per job; released is written at most once and never changes; an open
    ///    ask means nothing was released; a job never in the asking window has no asks. Every
    ///    ask, decline and release agreed with the model (stale numbers, wrong callers,
    ///    amounts, the window, identity, the cap).
    function invariant_askBounds() public view {
        assertEq(h.staleReleases(), 0, "a release against a stale ask number");
        assertEq(h.askMismatch(), 0, "requestAdvance disagrees with the model");
        assertEq(h.declineMismatch(), 0, "declineAdvance disagrees with the model");
        assertEq(h.releaseMismatch(), 0, "releaseAdvance disagrees with the model");
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
            assertLe(asks, vault.MAX_ASKS(), "more than 3 asks");
            assertLe(h.releaseCount(id), 1, "more than one release");
            assertEq(released, h.ghostReleased(id), "released changed after it was written");
            if (openAsk > 0) {
                assertEq(released, 0, "open ask after a release");
                assertGe(asks, 1);
            }
            JobVault.JobStatus s = vault.getJob(id).status;
            if (s == JobVault.JobStatus.Created || s == JobVault.JobStatus.Posted || s == JobVault.JobStatus.Cancelled) {
                assertEq(asks, 0, "an ask on a job that was never funded and claimed");
            }
        }
    }

    /// 8. pairCredited <= 1, creditsGranted <= 3, credits granted by customers == credits
    ///    received by operators (net of bob's seed) == credited pairs, accepted <= repaid <=
    ///    settled, settledJobs and repaidJobs match the accepted jobs, and every settlement
    ///    and refund changed the records exactly as the model says.
    function invariant_creditBounds() public view {
        assertEq(h.recordMismatch(), 0, "a settlement or refund changed the records wrongly");
        uint256[8] memory settled;
        uint256[8] memory repaid;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            if (j.status != JobVault.JobStatus.Accepted) continue;
            uint256 k = _idx(j.operatorId);
            settled[k] += 1;
            if (_released(id) > 0) repaid[k] += 1;
        }
        uint256 sumAccepted;
        uint256 sumGranted;
        uint256 sumPairs;
        for (uint256 k; k < 8; ++k) {
            uint256 id = ids[k];
            uint256 acc = vault.acceptedJobs(id) - (id == bobId ? SEEDED_CREDITS : 0);
            assertEq(vault.settledJobs(id), settled[k], "settledJobs == accepted jobs");
            assertEq(vault.repaidJobs(id), repaid[k], "repaidJobs == accepted jobs with a release");
            assertLe(acc, vault.repaidJobs(id), "credited <= repaid");
            assertLe(vault.repaidJobs(id), vault.settledJobs(id), "repaid <= settled");
            assertLe(vault.creditsGranted(id), vault.MAX_CREDITS_GRANTED(), "more than 3 credits granted");
            sumAccepted += acc;
            sumGranted += vault.creditsGranted(id);
            for (uint256 m; m < 8; ++m) {
                uint256 p = vault.pairCredited(id, ids[m]);
                assertLe(p, vault.PAIR_CREDIT_CAP(), "a pair credited twice");
                sumPairs += p;
            }
        }
        assertEq(sumAccepted, sumGranted, "credits received == credits granted");
        assertEq(sumAccepted, sumPairs, "credits received == credited pairs");
    }

    /// 9. Per job, against what was actually funded: a live job owes price minus release; an
    ///    ended job paid out exactly what came in (refund + release + net); a cancelled job
    ///    that was never funded moved nothing.
    function invariant_conservationPerJob() public view {
        uint256 inTotal;
        uint256 outTotal;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            uint256 funded = h.fundedIn(id);
            uint256 rel = h.paidRelease(id);
            uint256 net = h.paidNet(id);
            uint256 back = h.paidBack(id);
            inTotal += funded;
            outTotal += rel + net + back;
            if (j.status == JobVault.JobStatus.Created) {
                assertEq(funded + rel + net + back, 0, "an unfunded job moved money");
            } else if (j.status == JobVault.JobStatus.Cancelled) {
                assertEq(rel + net, 0, "a cancelled job paid the operator");
                assertEq(funded, vault.posted(id) ? j.customerPayment : 0, "a cancelled job's funding");
                assertEq(back, funded, "a cancelled post returns exactly what it took");
            } else if (j.status == JobVault.JobStatus.Accepted) {
                assertEq(back, 0);
                assertEq(funded, j.customerPayment);
                assertEq(rel + net, funded, "settled: release + net == funded");
            } else if (j.status == JobVault.JobStatus.Refunded) {
                assertEq(net, 0);
                assertEq(funded, j.customerPayment);
                assertEq(back + rel, funded, "refunded: refund + release == funded");
            } else {
                assertEq(funded, j.customerPayment, "a live job is fully funded");
                assertEq(net + back, 0);
                assertEq(funded - rel, j.customerPayment - _released(id), "live escrow");
            }
        }
        assertEq(inTotal - outTotal, vault.totalEscrowed(), "funded in - paid out == totalEscrowed");
    }

    /// 10. No value is created: every token minted is in the vault or a known wallet.
    function invariant_noValueCreated() public view {
        uint256 total = usdt.balanceOf(address(vault)) + usdt.balanceOf(h.NO_ID()) + usdt.balanceOf(h.DONOR())
            + usdt.balanceOf(SAFE);
        for (uint256 k; k < 7; ++k) total += usdt.balanceOf(h.holders(k));
        assertEq(total, h.ghostMinted());
        assertEq(usdt.totalSupply(), h.ghostMinted());
    }

    /// 11. Each Agent ID's claim count is exactly its live claimed posted jobs, and never over
    ///     the limit. A posted job has no operator until it is claimed.
    function invariant_claimsMatchLivePostedJobs() public view {
        uint256[8] memory live;
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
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
            ) live[_idx(j.operatorId)]++;
        }
        for (uint256 k; k < 8; ++k) {
            assertEq(vault.activeClaims(ids[k]), live[k], "activeClaims == live claimed posts");
            assertLe(live[k], vault.MAX_ACTIVE_CLAIMS());
        }
    }

    /// 12. The Agent ID gate: a wallet with no Agent ID never creates, posts, funds, claims,
    ///     asks or receives a release, and no ask or release goes through for a party whose
    ///     Agent ID changed since the job was bound.
    function invariant_gateHolds() public view {
        assertEq(h.noIdMoves(), 0, "a move by or for a wallet with no Agent ID");
        assertEq(h.identityBypass(), 0, "an ask or release after an identity change");
        assertEq(usdt.balanceOf(h.NO_ID()), 0);
    }

    /// A1: funding takes only an allowance equal to the price, and leaves none behind.
    function invariant_exactAllowanceOnly() public view {
        assertEq(h.inexactFunding(), 0, "funded with an allowance other than the price");
        assertEq(h.allowanceLeft(), 0, "an allowance was left after funding");
    }

    /// A2: delivery closes at the deadline; startWork and submitDelivery follow the model.
    function invariant_deliveryClosesAtTheDeadline() public view {
        assertEq(h.lateDeliveries(), 0, "a delivery at or after the deadline");
        assertEq(h.lifecycleMismatch(), 0, "startWork or submitDelivery disagrees with the model");
    }

    /// 13. With the vault paused and the registry reverting (or either alone), every exit and
    ///     every decline whose own conditions hold succeeds, while an ask and a release
    ///     revert (EnforcedPause first when paused). Every exit, stressed or not, agrees with
    ///     the model, and the stress is always lifted afterwards.
    function invariant_stressedExitsStayOpen() public view {
        assertEq(h.stressedBlocked(), 0, "an exit or decline was blocked while stopped");
        assertEq(h.stressedNewRisk(), 0, "an ask or release went through while stopped");
        assertEq(h.stressedWrongError(), 0, "a paused ask or release did not revert EnforcedPause first");
        assertEq(h.exitMismatch(), 0, "an exit disagrees with the model");
        assertFalse(vault.paused());
        assertFalse(registry.broken());
    }

    // ─────────────────────────────────────────────────────────────────────
    // Helpers and the run summary
    // ─────────────────────────────────────────────────────────────────────

    function _released(bytes32 id) internal view returns (uint256) {
        (, uint128 r,) = vault.advances(id);
        return r;
    }

    /// Index of an Agent ID in `ids`, or 8 when it is not one of them.
    function _idx(uint256 agentId) internal view returns (uint256 k) {
        for (k = 0; k < 8; ++k) {
            if (ids[k] == agentId) return k;
        }
    }

    function _isLive(JobVault.JobStatus s) internal pure returns (bool) {
        return s == JobVault.JobStatus.Posted || s == JobVault.JobStatus.Funded || s == JobVault.JobStatus.InProgress
            || s == JobVault.JobStatus.Delivered;
    }

    /// Proof that a run exercised every action and money path rather than reverting through
    /// them. Visible with -vv.
    function afterInvariant() public view {
        _summary();
    }

    function _summary() internal view {
        string[24] memory actions = [
            "createAndFund", "fund", "postJobFor", "claim", "ask", "decline", "release", "negotiate",
            "startAndDeliver", "accept", "finalize", "disputeAndResolve", "refund", "cancel", "cancelPosted",
            "fullCycle", "postedCycle", "flipIdentity", "stressedExit", "donate", "warp", "warpToEdge", "resolve", "creditRound"
        ];
        console2.log("== handler actions called ==");
        for (uint256 k; k < actions.length; ++k) console2.log(actions[k], h.calls(bytes32(bytes(actions[k]))));

        string[39] memory moves = [
            "createJob", "fund", "postJob", "claimJob", "requestAdvance", "reask", "declineAdvance",
            "declineSuggest", "releaseAdvance", "releaseFull", "releasePartial", "startWork", "submitDelivery",
            "lapsedAtDelivery", "acceptDelivery", "finalizeDelivery", "dispute", "resolveRefund", "resolveSettle",
            "refundByOperator", "refundByCustomer", "refundBySafe", "cancelByCustomer", "cancelByOperator",
            "cancelBySafe", "cancelPostedByCustomer", "cancelPostedBySafe", "creditGranted", "creditCapHit",
            "penaltyWriteOff", "smallWriteOff", "donation", "try.overCapAsk", "try.wrongCallerAsk",
            "try.staleRelease", "try.wrongCallerRelease", "try.belowMinRelease", "try.inexactAllowance",
            "try.stressedNewRisk"
        ];
        console2.log("== vault moves that succeeded (try.* = must-fail attempts made) ==");
        for (uint256 k; k < moves.length; ++k) console2.log(moves[k], h.oks(bytes32(bytes(moves[k]))));

        string[14] memory stressed = [
            "acceptDelivery", "finalizeDelivery", "dispute", "resolveRefund", "resolveSettle", "refundByOperator",
            "refundByCustomer", "refundBySafe", "cancelByCustomer", "cancelByOperator", "cancelBySafe",
            "cancelPostedByCustomer", "cancelPostedBySafe", "declineAdvance"
        ];
        console2.log("== exits and declines that succeeded while stopped ==");
        for (uint256 k; k < stressed.length; ++k) console2.log(stressed[k], h.stressedOks(k));
        console2.log("jobs, released now, written off", h.jobCount(), vault.totalOutstanding(), vault.totalWrittenOff());
    }
}
