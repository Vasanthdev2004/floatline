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
// flips identities in the registry (including a lapsed handle re-rented by another wallet and
// a balance that disagrees with the handle), sends tokens straight to the vault, and takes
// every exit, decline and withdrawn ask while the vault is paused and the registry reverts or
// answers with undecodable data.
//
// It also reaches the states a mainnet bug could hide in: releases of exactly 1 USDT and one
// unit under it; a cap squeezed below an open ask by a release on another job (releaseBlocker
// 9); the Safe lowering the job cap, pausing, and handing the admin role on after the delay
// (also to a party of an open dispute, whose ruling must revert); asks, releases and delivery
// at deadline - 1 and at the deadline; credit one step from the 10 USDT clamp and one penalty
// above the 30% floor; the operator withdrawing its ask; the customer's idle-claim refund
// before and after the grace and after startWork; and expenses over the budget or with a
// reused receipt.
//
// Each entry, ask, decline, withdrawal, release, expense, exit, admin move and releasable
// quote is checked against a reference model written from the spec
// (docs/design/customer-advances.md, section 10 as amended by section 19): before every call
// the handler predicts whether it must succeed, and counts any disagreement. Calls are made
// with try/catch or a low-level call, so an expected revert is caught and checked inside the
// handler and never stops a run; the invariants below are what must hold after every call.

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
    address public constant SAFE2 = address(0x5AF2); // a second Safe the admin role can move to
    address public constant NO_ID = address(0xBAD);
    address public constant DONOR = address(0xD0D0);
    bytes32 public constant TERMS = keccak256("terms");
    uint256 internal constant MIN = 0.1e18; // MIN_ADVANCE
    uint256 internal constant ONE = 1e18; // MIN_CREDIT_PRINCIPAL

    // Exits, by kind. In stressedExit, kind N_EXITS (DECLINE) is declineAdvance and kind
    // WITHDRAW is the operator's withdrawAsk.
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
    uint8 public constant DECLINE = 13;
    uint8 public constant WITHDRAW = 14;
    uint8 public constant N_STRESSED = 15; // exits, the decline and the withdrawal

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
    uint256 public immutable launchCap; // maxJobPayment at the start; adminMove can restore it

    // Expenses: every receipt recorded, and the sum recorded per job.
    bytes32[] public receipts;
    bytes32 internal lastReceipt;
    mapping(bytes32 => uint256) public ghostExpenses;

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
    uint256 public stressedWrongError; // a paused new-risk call did not revert EnforcedPause first
    uint256 public fundMismatch; // fund disagreed with the model (pause, status, deadline, cap, identity, allowance)
    uint256 public claimMismatch; // claimJob disagreed with the model
    uint256 public capBypass; // a job was created or posted above maxJobPayment
    uint256 public withdrawMismatch; // withdrawAsk disagreed with the model or changed more than the open ask
    uint256 public expenseMismatch; // recordExpense disagreed with the model
    uint256 public adminMismatch; // an admin move (cap, pause, handoff, ruling by a party) broke its rules
    uint256 public rerentMismatch; // after a re-rent, creditOf did not report the ID's record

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
        launchCap = v.maxJobPayment();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Views for the invariants
    // ─────────────────────────────────────────────────────────────────────

    function jobCount() external view returns (uint256) {
        return jobIds.length;
    }

    function idAt(uint256 k) public view returns (uint256) {
        return uint256(keccak256(bytes(handles[k])));
    }

    function receiptCount() external view returns (uint256) {
        return receipts.length;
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
        pay = _bound(pay, 1e18, launchCap + 1e18);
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
        pay = _bound(pay, 1e18, launchCap + 1e18);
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
    /// partial amount, the minimum, one unit under it, more than the ask, exactly 1 USDT, or
    /// 1 USDT minus one unit (the last two when the ask's range allows them). When
    /// (mode / 4000) % 4 != 0, the job is the first from i with an ask open; otherwise job i.
    function release(uint256 i, uint256 amt, uint256 mode) external {
        calls["release"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        if ((mode / 4000) % 4 != 0) id = _withOpenAsk(i, id);
        (address caller, uint8 askNo) = _releaseCallerAndNumber(id, mode);
        uint256 amount = _releaseAmount(id, _openAsk(id), amt, (mode / 500) % 8);
        _doRelease(id, caller, askNo, amount);
    }

    function _releaseCallerAndNumber(bytes32 id, uint256 mode) internal returns (address caller, uint8 askNo) {
        JobVault.Job memory j = vault.getJob(id);
        (,, uint8 asks) = vault.advances(id);
        uint256 cm = mode % 10;
        caller = j.customer;
        if (cm == 6) caller = _sender(j.operator);
        else if (cm == 7) caller = vault.admin();
        else if (cm == 8) caller = NO_ID;
        else if (cm == 9) caller = _stranger(j, mode / 10);
        if (caller != j.customer) oks["try.wrongCallerRelease"]++;
        uint256 v = (mode / 100) % 5;
        askNo = asks;
        if (v == 3) askNo = asks + 1;
        else if (v == 4 && asks > 0) askNo = asks - 1;
        if (askNo != asks) oks["try.staleRelease"]++;
    }

    /// A withdrawal of the open ask by the operator, the customer or a stranger, against the
    /// current or a stale ask number. Three times in four on the first job (from i) with an ask
    /// open (when none is, the operator of the first job where an ask is possible asks its
    /// whole cap first), so withdrawals that must succeed are common (also after the deadline,
    /// where the ask has lapsed); otherwise on job i, whatever its state. One time in four, the
    /// operator's withdrawal of the current ask is taken while the vault is stopped.
    function withdraw(uint256 i, uint256 mode) external {
        calls["withdraw"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        if (mode % 4 != 0) {
            id = _withOpenAsk(i, id);
            if (_openAsk(id) == 0) id = _askSomewhere(i, id);
        }
        JobVault.Job memory j = vault.getJob(id);
        (,, uint8 asks) = vault.advances(id);
        uint256 cm = (mode / 4) % 6;
        uint256 v = (mode / 144) % 4;
        if (cm < 4 && v < 2 && (mode >> 10) % 4 == 1) {
            _stressed(id, WITHDRAW, mode >> 12);
            return;
        }
        address caller = cm == 4 ? j.customer : (cm == 5 ? _stranger(j, mode / 24) : _sender(j.operator));
        if (caller != j.operator) oks["try.wrongCallerWithdraw"]++;
        uint8 askNo = v == 2 ? asks + 1 : (v == 3 && asks > 0 ? asks - 1 : asks);
        if (askNo != asks) oks["try.staleWithdraw"]++;
        _doWithdraw(id, caller, askNo);
    }

    /// The operator of the first job from i where an ask is possible asks its whole cap.
    function _askSomewhere(uint256 i, bytes32 fallback_) internal returns (bytes32) {
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            if (vault.releasable(id).askBlocker == 0) {
                _doAsk(id, vault.getJob(id).operator, refCap(id));
                return id;
            }
        }
        return fallback_;
    }

    /// The first job from i that is Funded or InProgress, or `fallback_`.
    function _working(uint256 i, bytes32 fallback_) internal view returns (bytes32) {
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            JobVault.JobStatus s = vault.getJob(id).status;
            if (s == JobVault.JobStatus.Funded || s == JobVault.JobStatus.InProgress) return id;
        }
        return fallback_;
    }

    function _withOpenAsk(uint256 i, bytes32 fallback_) internal view returns (bytes32) {
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            JobVault.JobStatus s = vault.getJob(id).status;
            if (_openAsk(id) != 0 && (s == JobVault.JobStatus.Funded || s == JobVault.JobStatus.InProgress)) return id;
        }
        return fallback_;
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

    /// Start, record an expense (see _expense), and two times in three deliver. When
    /// (amt >> 128) % 4 != 0, the job is the first from i that is Funded or InProgress, so
    /// expenses land on live work; otherwise job i, whatever its state.
    function startAndDeliver(uint256 i, uint256 mode, uint256 amt) external {
        calls["startAndDeliver"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        if ((amt >> 128) % 4 != 0) id = _working(i, id);
        _start(id);
        _expense(id, mode / 3, amt);
        if (mode % 3 != 0) _deliver(id);
    }

    /// An expense by the operator (one time in six by the customer): one unit more than what is
    /// left of the budget, exactly what is left, or any amount from 0 to one unit past the
    /// budget; with a fresh receipt, the zero hash, or (one time in four) the last receipt
    /// recorded, again.
    function _expense(bytes32 id, uint256 mode, uint256 amt) internal {
        JobVault.Job memory j = vault.getJob(id);
        address caller = mode % 6 == 5 ? j.customer : _sender(j.operator);
        (uint256 amount, bytes32 receipt) = _expenseArgs(j, mode / 6, amt);
        bool expected = caller == j.operator && j.status == JobVault.JobStatus.InProgress && amount != 0
            && receipt != bytes32(0) && !vault.usedReceiptHashes(receipt)
            && j.onchainExpenses + amount <= j.maxOperatingBudget;
        uint256 t0 = usdt.transferCount();
        bool done;
        vm.prank(caller);
        try vault.recordExpense(id, amount, receipt) {
            done = true;
        } catch {}
        if (done) _afterExpense(id, j.onchainExpenses, amount, receipt, t0);
        if (done != expected) expenseMismatch++;
    }

    function _expenseArgs(JobVault.Job memory j, uint256 r, uint256 amt)
        internal
        returns (uint256 amount, bytes32 receipt)
    {
        uint256 left = j.maxOperatingBudget > j.onchainExpenses ? j.maxOperatingBudget - j.onchainExpenses : 0;
        uint256 a = amt % 4;
        amount = a == 0 ? left + 1 : (a == 1 ? left : _bound(amt >> 2, 0, j.maxOperatingBudget + 1));
        if (amount > left) oks["try.overBudgetExpense"]++;
        uint256 rm = r % 8;
        if (rm < 2 && lastReceipt != bytes32(0)) {
            receipt = lastReceipt;
            oks["try.reusedReceipt"]++;
        } else if (rm != 2) {
            receipt = keccak256(abi.encode("receipt", ++nonce));
        } // rm == 2: the zero hash
    }

    function _afterExpense(bytes32 id, uint256 spentBefore, uint256 amount, bytes32 receipt, uint256 t0) internal {
        oks["recordExpense"]++;
        ghostExpenses[id] += amount;
        receipts.push(receipt);
        lastReceipt = receipt;
        if (vault.getJob(id).onchainExpenses != spentBefore + amount || !vault.usedReceiptHashes(receipt)) {
            expenseMismatch++;
        }
        if (usdt.transferCount() != t0) expenseMismatch++; // accounting only: no tokens move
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
        pay = _bound(pay, 2e18, vault.maxJobPayment());
        bytes32 id = _createJob(op, cu, pay, _budget(pay, flow), uint64(block.timestamp + 1 days));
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

    /// The job's budget in a biased path: the price; a quarter of it ((flow >> 12) % 4 == 3),
    /// so the budget binds the cap; or ((flow >> 12) % 4 == 2) 1 USDT minus one unit, 1 USDT or
    /// 1 USDT plus one unit, so a release of the whole cap lands on each side of the credit
    /// and penalty line.
    function _budget(uint256 pay, uint256 flow) internal pure returns (uint256) {
        uint256 b = (flow >> 12) % 4;
        if (b == 3) return pay / 4;
        if (b == 2) return ONE - 1 + (flow >> 22) % 3;
        return pay;
    }

    /// Biased path for posted jobs: post, claim, negotiate, then deliver and accept (0), the
    /// operator's refund (1), a refund ruling (2), finalize after the review period (5) or a
    /// settle ruling (6); or leave the job claimed and live (3), so the operator's claim limit
    /// gets hit; or leave it delivered (4); or never deliver and take the timeout refund (7).
    function postedCycle(uint256 o, uint256 c, uint256 pay, uint256 flow, uint256 ending, uint256 seedA, uint256 seedR)
        external
    {
        calls["postedCycle"]++;
        pay = _bound(pay, 2e18, vault.maxJobPayment());
        bytes32 id = _post(_customer(c), pay, _budget(pay, flow), uint64(block.timestamp + 1 days), 0);
        if (id == bytes32(0) || !_claim(id, _operator(o))) return;
        _negotiateOn(id, flow, seedA, seedR);
        uint256 e = ending % 8;
        if (e == 3) return;
        if (e == 7) {
            vm.warp(vault.getJob(id).deadline);
            _end(id, (flow >> 19) % 2 == 0 ? REFUND_CUST : REFUND_SAFE, flow);
            return;
        }
        _start(id);
        _deliver(id);
        if (e == 0) {
            _end(id, ACCEPT, flow);
        } else if (e == 1) {
            _end(id, REFUND_OP, flow);
        } else if (e == 2 || e == 6) {
            _end(id, DISPUTE, flow);
            _end(id, e == 2 ? RESOLVE_REFUND : RESOLVE_SETTLE, flow >> 1);
        } else if (e == 5) {
            vm.warp(block.timestamp + vault.REVIEW_PERIOD());
            _end(id, FINALIZE, flow);
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Actions: the states a mainnet bug could hide in
    // ─────────────────────────────────────────────────────────────────────

    /// A cap squeezed below an open ask. Jobs A and B for one operator, with different
    /// customers: the whole cap is asked on A and left open; the whole cap is asked and released
    /// on B (one time in four the operator then refunds B, so the loss is for good). A's cap is
    /// recomputed at its release: the quote, a release of the whole ask and one of its minimum
    /// are checked against the model. When B used up the headroom, releaseBlocker is 9.
    function squeeze(uint256 o, uint256 c1, uint256 c2, uint256 pay, uint256 mode) external {
        calls["squeeze"]++;
        address op = _operator(o);
        address cuA = _customer(c1);
        address cuB = _customer(c2);
        if (cuB == cuA) cuB = cuA == holders[4] ? holders[5] : holders[4];
        uint256 payA = _bound(pay, 2e18, vault.maxJobPayment());
        bytes32 a = _createJob(op, cuA, payA, payA, uint64(block.timestamp + 1 days));
        if (a == bytes32(0) || !_fund(a, 0) || vault.releasable(a).askBlocker != 0) return;
        (bool okA, uint8 nA) = _doAsk(a, op, refCap(a));
        if (!okA) return;
        _squeezeWith(op, cuB, mode % 2 == 0 ? vault.maxJobPayment() : payA, (mode >> 1) % 4 == 3);
        _checkQuote(a);
        if (vault.releasable(a).releaseBlocker == 9) oks["releaseBlocker9"]++;
        uint256 askA = _openAsk(a);
        _doRelease(a, cuA, nA, askA);
        _doRelease(a, cuA, nA, refMinRelease(askA));
    }

    function _squeezeWith(address op, address cu, uint256 pay, bool refundAfter) internal {
        bytes32 b = _createJob(op, cu, pay, pay, uint64(block.timestamp + 1 days));
        if (b == bytes32(0) || !_fund(b, 0) || vault.releasable(b).askBlocker != 0) return;
        (bool ok, uint8 n) = _doAsk(b, op, refCap(b));
        if (!ok) return;
        _doRelease(b, cu, n, _openAsk(b));
        if (refundAfter) _tryExit(b, REFUND_OP);
    }

    /// Moves at the last second. On the first job (from i) where an ask is possible: warp to
    /// deadline - 1, start the work and negotiate (a release there is the last one allowed);
    /// then at the deadline an ask, a release of any ask still open and the delivery must all
    /// fail, and the customer (or the Safe) takes the timeout refund, which writes off what was
    /// released at deadline - 1.
    function lastSecond(uint256 i, uint256 flow, uint256 seedA, uint256 seedR) external {
        calls["lastSecond"]++;
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            if (vault.releasable(id).askBlocker == 0) {
                _lastSecondOn(id, flow, seedA, seedR);
                return;
            }
        }
    }

    function _lastSecondOn(bytes32 id, uint256 flow, uint256 seedA, uint256 seedR) internal {
        JobVault.Job memory j = vault.getJob(id);
        vm.warp(uint256(j.deadline) - 1);
        _start(id);
        _negotiateOn(id, flow, seedA, seedR);
        if (_released(id) != 0) oks["releaseAtLastSecond"]++;
        vm.warp(j.deadline);
        _doAsk(id, j.operator, MIN);
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        if (openAsk != 0) _doRelease(id, j.customer, asks, openAsk);
        _deliver(id);
        _end(id, (flow >> 19) % 2 == 0 ? REFUND_CUST : REFUND_SAFE, flow);
    }

    /// A15: a fresh post is claimed (by the first operator from o that may claim); then the
    /// operator does nothing (0 and 3), draws a release (2) or starts work (1). The customer's
    /// refund is tried at the claim, one second before the grace ends and when it ends (while
    /// the vault is stopped in mode 3); the model passes it only on an idle claim at the end
    /// of the grace.
    function idleClaim(uint256 o, uint256 c, uint256 pay, uint256 mode) external {
        calls["idleClaim"]++;
        uint256 p = _bound(pay, 2e18, vault.maxJobPayment());
        bytes32 id = _post(_customer(c), p, p, uint64(block.timestamp + 1 days), 0);
        if (id == bytes32(0)) return;
        bool claimed;
        for (uint256 k; k < 4 && !claimed; ++k) {
            claimed = _claim(id, _operator(o % 4 + k));
        }
        if (!claimed) return;
        uint256 m = mode % 4;
        if (m == 1) {
            _start(id);
            oks["try.idleAfterStart"]++;
        } else if (m == 2) {
            _negotiateOn(id, 1 << 14, 0, 0);
            if (_released(id) != 0) oks["try.idleAfterRelease"]++;
        }
        oks["try.idleBeforeGrace"]++;
        _tryExit(id, REFUND_CUST);
        uint256 graceEnd = uint256(vault.claimedAt(id)) + vault.CLAIM_START_GRACE();
        if (graceEnd - 1 > block.timestamp) vm.warp(graceEnd - 1);
        _tryExit(id, REFUND_CUST);
        vm.warp(graceEnd);
        if (m == 3) _stressed(id, REFUND_CUST, mode >> 2);
        else _tryExit(id, REFUND_CUST);
        if (vault.getJob(id).status == JobVault.JobStatus.Refunded) oks["idleClaimRefund"]++;
    }

    /// A17: the admin cannot rule on a dispute where it is the customer or the operator. On an
    /// open dispute (one is made when none is open), the admin role is handed to the customer
    /// (even mode) or the operator (odd), after the delay; its ruling must revert NotAuthorized.
    /// One time in two the role then goes back to the Safe, which may rule.
    function partyRuling(uint256 i, uint256 mode) external {
        calls["partyRuling"]++;
        bytes32 id = _openDispute(i);
        if (id == bytes32(0)) {
            _fullCycle(_operator(i), _customer(i / 4), 3e18, 0, 9, 0, 0);
            if (jobIds.length > 0) id = _openDispute(jobIds.length - 1);
        }
        if (id == bytes32(0)) return;
        JobVault.Job memory j = vault.getJob(id);
        address party = mode % 2 == 0 ? j.customer : j.operator;
        _handoff(party);
        if (vault.admin() != party) return;
        oks["try.partyRuling"]++;
        uint8 kind = (mode >> 1) % 2 == 0 ? RESOLVE_REFUND : RESOLVE_SETTLE;
        _tryExit(id, kind); // the model says it must fail
        vm.prank(party);
        (bool ok, bytes memory err) =
            address(vault).call(abi.encodeCall(JobVault.resolveDispute, (id, kind == RESOLVE_REFUND)));
        if (ok || bytes4(err) != JobVault.NotAuthorized.selector) adminMismatch++;
        if ((mode >> 2) % 2 == 0) {
            _handoff(SAFE);
            _tryExit(id, kind); // the Safe is no party: due
        }
    }

    function _openDispute(uint256 i) internal view returns (bytes32) {
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(i % n + t) % n];
            if (vault.getJob(id).status == JobVault.JobStatus.Delivered && vault.disputed(id)) return id;
        }
        return bytes32(0);
    }

    /// The Safe's own moves. mode % 4: 0 set the job cap (within [2, 20] USDT, back to the
    /// launch cap, or out of range, which must revert), then try to fund or claim a waiting job,
    /// which must revert JobTooLarge when its price is now over the cap; 1 hand the admin role
    /// to another Safe or to a holder, accepted after the delay; 2 start a handoff and cancel
    /// it; 3 pause, try every function, and unpause.
    function adminMove(uint256 mode, uint256 v) external {
        calls["adminMove"]++;
        uint256 m = mode % 4;
        if (m == 0) _setCap(v);
        else if (m == 1) _handoff(_adminCandidate(v));
        else if (m == 2) _cancelHandoff(v);
        else _pauseSweep(v);
    }

    function _adminCandidate(uint256 v) internal view returns (address) {
        uint256 k = v % 3;
        if (k == 0) return SAFE;
        if (k == 1) return SAFE2;
        return holders[(v / 3) % 7];
    }

    function _setCap(uint256 v) internal {
        uint256 s = v % 4;
        uint256 value;
        if (s == 0) value = launchCap;
        else if (s == 3) value = (v >> 2) % 2 == 0 ? _bound(v >> 3, 0, 2e18 - 1) : _bound(v >> 3, 20e18 + 1, type(uint256).max);
        else value = _bound(v >> 2, 2e18, 20e18);
        bool expected = value >= 2e18 && value <= 20e18;
        uint256 before = vault.maxJobPayment();
        if (expected && value < before) _waitAtCap(before, v);
        vm.prank(NO_ID);
        (bool bad,) = address(vault).call(abi.encodeCall(JobVault.setMaxJobPayment, (value)));
        vm.prank(vault.admin());
        (bool ok,) = address(vault).call(abi.encodeCall(JobVault.setMaxJobPayment, (value)));
        if (bad || ok != expected || vault.maxJobPayment() != (ok ? value : before)) adminMismatch++;
        if (!ok) return;
        oks["setMaxJobPayment"]++;
        _waitingMeetsCap(v);
    }

    /// Before the cap is lowered: a job created at the current cap and left unfunded, and one
    /// posted at it and left unclaimed.
    function _waitAtCap(uint256 cap, uint256 v) internal {
        _createJob(_operator(v >> 8), _customer(v >> 10), cap, cap, uint64(block.timestamp + 1 days));
        _post(_customer(v >> 12), cap, cap, uint64(block.timestamp + 1 days), 0);
    }

    /// The newest job waiting to be funded, and the newest waiting to be claimed, meet the cap
    /// as it is now.
    function _waitingMeetsCap(uint256 v) internal {
        uint256 n = jobIds.length;
        bool funded;
        bool claimed;
        for (uint256 t; t < n && t < 40 && !(funded && claimed); ++t) {
            bytes32 id = jobIds[n - 1 - t];
            JobVault.JobStatus st = vault.getJob(id).status;
            if (!funded && st == JobVault.JobStatus.Created) {
                funded = true;
                _fund(id, 0);
            } else if (!claimed && st == JobVault.JobStatus.Posted) {
                claimed = true;
                _claim(id, _operator(v >> 8));
            }
        }
    }

    /// The admin role moves to `to`: a stranger cannot start the handoff, `to` cannot accept
    /// before the delay, the old admin cannot accept it, and after the delay `to` accepts and
    /// the old admin is refused.
    function _handoff(address to) internal {
        address cur = vault.admin();
        if (to == cur) return;
        vm.prank(NO_ID);
        (bool bad,) = address(vault).call(abi.encodeCall(JobVault.transferAdmin, (to)));
        if (bad) adminMismatch++;
        vm.prank(cur);
        (bool ok,) = address(vault).call(abi.encodeCall(JobVault.transferAdmin, (to)));
        if (!ok || vault.pendingAdmin() != to) {
            adminMismatch++;
            return;
        }
        vm.prank(to);
        (bool early, bytes memory e1) = address(vault).call(abi.encodeCall(JobVault.acceptAdmin, ()));
        if (early || bytes4(e1) != JobVault.AdminTransferTimelocked.selector) adminMismatch++;
        vm.prank(cur);
        (bool wrong, bytes memory e2) = address(vault).call(abi.encodeCall(JobVault.acceptAdmin, ()));
        if (wrong || bytes4(e2) != JobVault.NotPendingAdmin.selector) adminMismatch++;
        vm.warp(block.timestamp + vault.ADMIN_TRANSFER_DELAY());
        vm.prank(to);
        (ok,) = address(vault).call(abi.encodeCall(JobVault.acceptAdmin, ()));
        if (!ok || vault.admin() != to || vault.pendingAdmin() != address(0) || vault.adminTransferAcceptableAt() != 0)
        {
            adminMismatch++;
            return;
        }
        oks["adminTransferred"]++;
        vm.prank(cur);
        (bad,) = address(vault).call(abi.encodeCall(JobVault.setPaused, (true)));
        if (bad) adminMismatch++;
    }

    /// A handoff started and then cancelled (a transfer to the current admin): nothing is
    /// pending and the would-be admin cannot accept, even after the delay. The zero address is
    /// refused.
    function _cancelHandoff(uint256 v) internal {
        address cur = vault.admin();
        address to = _adminCandidate(v);
        if (to == cur) to = cur == SAFE ? SAFE2 : SAFE;
        vm.startPrank(cur);
        (bool zero,) = address(vault).call(abi.encodeCall(JobVault.transferAdmin, (address(0))));
        (bool started,) = address(vault).call(abi.encodeCall(JobVault.transferAdmin, (to)));
        (bool cancelled,) = address(vault).call(abi.encodeCall(JobVault.transferAdmin, (cur)));
        vm.stopPrank();
        if (zero || !started || !cancelled) adminMismatch++;
        if (vault.pendingAdmin() != address(0) || vault.adminTransferAcceptableAt() != 0) adminMismatch++;
        vm.warp(block.timestamp + vault.ADMIN_TRANSFER_DELAY());
        vm.prank(to);
        (bool accepted,) = address(vault).call(abi.encodeCall(JobVault.acceptAdmin, ()));
        if (accepted || vault.admin() != cur) adminMismatch++;
        oks["adminTransferCancelled"]++;
    }

    /// Paused by the admin (a stranger can neither pause nor unpause): every new-risk call
    /// reverts EnforcedPause first; work, expenses, delivery, a decline and a withdrawal follow
    /// their own rules, as if nothing were paused.
    function _pauseSweep(uint256 v) internal {
        (bytes32 id, bool ok) = _job(v);
        if (!ok) return;
        address adm = vault.admin();
        vm.prank(NO_ID);
        (bool bad,) = address(vault).call(abi.encodeCall(JobVault.setPaused, (true)));
        if (bad) adminMismatch++;
        vm.prank(adm);
        vault.setPaused(true);
        oks["pauseSweep"]++;
        _stressedNewRisk(id, true, false);
        _checkQuote(id);
        _start(id);
        _expense(id, v >> 8, v >> 16);
        if ((v >> 4) % 2 == 0) _deliver(id);
        JobVault.Job memory j = vault.getJob(id);
        (,, uint8 asks) = vault.advances(id);
        if ((v >> 5) % 2 == 0) _doWithdraw(id, _sender(j.operator), asks);
        else _doDecline(id, j.customer, asks, 0);
        vm.prank(NO_ID);
        (bad,) = address(vault).call(abi.encodeCall(JobVault.setPaused, (false)));
        if (bad || !vault.paused()) adminMismatch++;
        vm.prank(adm);
        vault.setPaused(false);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Actions: the world around the vault
    // ─────────────────────────────────────────────────────────────────────

    /// A holder's handle changes (to one another holder may share), lapses, or comes back; a
    /// lapsed handle is re-rented by another holder's wallet; or the balance and the handle
    /// disagree (balance 0 with a handle still set, or balance 1 with no handle).
    function flipIdentity(uint256 who, uint256 mode) external {
        calls["flipIdentity"]++;
        uint256 k = who % 7;
        address w = holders[k];
        uint256 m = mode % 8;
        if (m == 2) {
            registry.setHandle(w, handles[7]);
        } else if (m == 3) {
            registry.clear(w);
            registry.clearBalance(w);
        } else if (m == 4) {
            _rerent(k, (k + 1 + (mode / 8) % 6) % 7, mode / 48);
        } else if (m == 5) {
            registry.setBalance(w, 0); // the token is gone, the handle is still set
        } else if (m == 6) {
            registry.clear(w); // the handle lapsed, the soulbound token is still held
            registry.setBalance(w, 1);
        } else {
            registry.clearBalance(w);
            registry.setHandle(w, handles[k]);
        }
    }

    /// Holder a's handle lapses and holder b's wallet rents it: b now carries a's Agent ID, with
    /// a's outstanding releases, write-offs and credit (creditOf must say so), and a's wallet
    /// carries none. Then one exit due on a live job of a's wallet is taken: exits never read
    /// the registry, so a's jobs still end.
    function _rerent(uint256 a, uint256 b, uint256 s) internal {
        registry.clear(holders[a]);
        registry.clearBalance(holders[a]);
        registry.clearBalance(holders[b]);
        registry.setHandle(holders[b], handles[a]);
        oks["rerent"]++;
        uint256 ida = idAt(a);
        JobVault.Credit memory cr = vault.creditOf(holders[b]);
        if (
            cr.agentId != ida || cr.rateBps != refRate(ida) || cr.grossLimit != refLimit(ida)
                || cr.headroom != refHeadroom(ida) || cr.creditedRepayments != vault.acceptedJobs(ida)
                || cr.writeOffs != vault.writtenOffJobs(ida) || cr.outstanding != vault.idOutstanding(ida)
                || cr.lostPrincipal != vault.writtenOffPrincipal(ida)
        ) rerentMismatch++;
        if (vault.creditOf(holders[a]).agentId != 0) rerentMismatch++;
        _exitFor(holders[a], s);
    }

    function _exitFor(address w, uint256 s) internal {
        uint256 n = jobIds.length;
        for (uint256 t; t < n && t < 40; ++t) {
            bytes32 id = jobIds[(s % n + t) % n];
            JobVault.Job memory j = vault.getJob(id);
            if (j.customer != w && j.operator != w) continue;
            for (uint256 k; k < N_EXITS; ++k) {
                if (!_isDue(id, k)) continue;
                (, bool done) = _tryExit(id, uint8(k));
                if (done) oks["exitAfterRerent"]++;
                return;
            }
        }
    }

    /// The vault is stopped: paused and the registry reverting, paused only, or the registry
    /// reverting only (one time in two, when it is down, it answers with bytes that do not
    /// decode instead). Every new-risk call must revert (EnforcedPause first when paused);
    /// releasable must still answer; then one exit, a decline or a withdrawal is taken, and it
    /// must succeed exactly when its own conditions hold, as if nothing were stopped. Three
    /// times in four the exit is one that is due on the job (or on one of the next few), so the
    /// stopped vault is tested mostly on exits that must succeed.
    function stressedExit(uint256 i, uint256 kind, uint256 mode) external {
        calls["stressedExit"]++;
        (bytes32 id, bool ok) = _job(i);
        if (!ok) return;
        uint256 k = kind % N_STRESSED;
        if ((kind >> 8) % 4 != 0) (id, k) = _dueExit(i, k);
        _stressed(id, k, mode);
    }

    /// Exit k (DECLINE: a plain decline of the current ask; WITHDRAW: the operator withdraws
    /// it) on this job while the vault is stopped (mode % 3: 0 paused and registry down, 1
    /// paused, 2 registry down; registry down means reverting, or when (mode / 3) is odd,
    /// answering with undecodable data).
    function _stressed(bytes32 id, uint256 k, uint256 mode) internal {
        uint256 m = mode % 3;
        bool paused = m != 2;
        bool broken = m != 1;
        bool junk = broken && (mode / 3) % 2 == 1;
        address adm = vault.admin();
        if (paused) {
            vm.prank(adm);
            vault.setPaused(true);
        }
        if (junk) registry.setGarbage(true);
        else if (broken) registry.setBroken(true);

        _stressedNewRisk(id, paused, junk);
        _checkQuote(id);
        bool expected;
        bool done;
        if (k == DECLINE || k == WITHDRAW) {
            JobVault.Job memory j = vault.getJob(id);
            (,, uint8 asks) = vault.advances(id);
            if (k == DECLINE) {
                expected = _declineOk(id, j.customer, asks, 0);
                done = _doDecline(id, j.customer, asks, 0);
            } else {
                expected = _withdrawOk(id, _sender(j.operator), asks);
                done = _doWithdraw(id, _sender(j.operator), asks);
            }
        } else {
            (expected, done) = _tryExit(id, uint8(k));
        }
        if (expected && !done) stressedBlocked++;
        if (done) stressedOks[k]++;

        if (junk) registry.setGarbage(false);
        else if (broken) registry.setBroken(false);
        if (paused) {
            vm.prank(adm);
            vault.setPaused(false);
        }
    }

    /// Take an exit in a biased path, while stopped when (flow >> 15) % 4 == 1.
    function _end(bytes32 id, uint8 kind, uint256 flow) internal {
        if ((flow >> 15) % 4 == 1) _stressed(id, kind, flow >> 17);
        else _tryExit(id, kind);
    }

    /// The first job (from i) on which exit k0 is due (DECLINE is a decline, WITHDRAW a
    /// withdrawal); failing that, the first job with any exit due, and one of its due exits;
    /// failing that, job i and k0.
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
            uint256[15] memory due;
            uint256 m;
            for (uint256 k; k < N_STRESSED; ++k) {
                if (_isDue(id, k)) due[m++] = k;
            }
            if (m > 0) return (id, due[k0 % m]);
        }
        return (jobIds[i % n], k0);
    }

    function _isDue(bytes32 id, uint256 k) internal view returns (bool expected) {
        if (k == DECLINE) {
            (,, uint8 asks) = vault.advances(id);
            return _declineOk(id, vault.getJob(id).customer, asks, 0);
        }
        if (k == WITHDRAW) {
            (,, uint8 asks) = vault.advances(id);
            return _withdrawOk(id, _sender(vault.getJob(id).operator), asks);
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
    // with a stale number; 128 a release under the minimum; 256 the operator withdraws the ask
    // and asks again; 512 partial release.
    // (flow >> 10) % 4 == 3 leaves the ask open; (flow >> 12) % 4 sets the budget (_budget);
    // (flow >> 14) % 2 == 1 makes the opening ask the whole cap.
    function _negotiateOn(bytes32 id, uint256 flow, uint256 seedA, uint256 seedR) internal {
        (bool ok, uint8 n) = _openingAsk(id, flow, seedA);
        if (!ok) return;
        // With the budget at the 1 USDT line, the whole-cap ask goes straight to its release.
        if ((flow >> 12) % 4 == 2) return _releaseOpenAsk(id, n, flow, seedR);
        uint256 other = uint256(keccak256(abi.encode(seedA)));
        if (flow & 4 != 0) (ok, n) = _declineThenReask(id, n, flow, other, seedR);
        else if (flow & 16 != 0) (ok, n) = _replaceAsk(id, n, other);
        if (!ok) return;
        if (flow & 256 != 0) (ok, n) = _withdrawThenReask(id, n, uint256(keccak256(abi.encode(other))));
        if (!ok) return;
        _releaseOpenAsk(id, n, flow, seedR);
    }

    /// A16: a withdrawal with a stale number and one by the customer must fail; the operator's
    /// withdrawal of the current ask succeeds; then a release and a decline of the withdrawn
    /// ask must fail; then the operator asks again (if it has asks left).
    function _withdrawThenReask(bytes32 id, uint8 n, uint256 other) internal returns (bool, uint8) {
        JobVault.Job memory j = vault.getJob(id);
        uint256 asked = _openAsk(id);
        oks["try.staleWithdraw"]++;
        _doWithdraw(id, j.operator, n + 1);
        oks["try.wrongCallerWithdraw"]++;
        _doWithdraw(id, j.customer, n);
        if (!_doWithdraw(id, j.operator, n)) return (false, n);
        oks["try.withdrawnRelease"]++;
        _doRelease(id, j.customer, n, asked);
        _doDecline(id, j.customer, n, 0);
        return _doAsk(id, j.operator, _bound(other, MIN, _capOrMin(id)));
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
        // Half the time the whole cap (so releases of 1 USDT or more, and credits, are common),
        // and always when the budget sits at the 1 USDT line (_budget).
        bool whole = (flow >> 14) % 2 == 1 || (flow >> 12) % 4 == 2;
        return _doAsk(id, j.operator, whole ? cap : _bound(seedA, MIN, cap));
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
            _doRelease(id, vault.admin(), n, openAsk);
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
        bool part = flow & 512 != 0 && maxR > minR && (flow >> 12) % 4 != 2; // whole at the 1 USDT line
        uint256 amount = part ? _bound(seedR, minR, maxR - 1) : maxR;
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
        if (pick == 6 || pick == 7) {
            // Exactly 1 USDT, or one unit under it, when the ask's range allows it.
            uint256 x = pick == 6 ? ONE : ONE - 1;
            if (x < minR || x > maxR) return maxR;
            oks[pick == 6 ? bytes32("try.releaseAtOne") : bytes32("try.releaseBelowOne")]++;
            return x;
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

    /// A16: a withdrawal clears only the open ask (the ask count and the release stay), moves
    /// no money, and leaves releasable reporting releaseBlocker 8 inside the window.
    function _doWithdraw(bytes32 id, address caller, uint8 askNo) internal returns (bool ok) {
        bool expected = _withdrawOk(id, caller, askNo);
        (uint128 openBefore, uint128 releasedBefore, uint8 asksBefore) = vault.advances(id);
        uint256 t0 = usdt.transferCount();
        vm.prank(caller);
        try vault.withdrawAsk(id, askNo) {
            ok = true;
        } catch {}
        if (ok) {
            oks["withdrawAsk"]++;
            if (block.timestamp >= vault.getJob(id).deadline) oks["withdrawLapsed"]++;
            (uint128 openAsk, uint128 released, uint8 asks) = vault.advances(id);
            if (openBefore == 0 || openAsk != 0 || released != releasedBefore || asks != asksBefore) {
                withdrawMismatch++;
            }
            if (usdt.transferCount() != t0) withdrawMismatch++; // a withdrawal moves no money
            _checkQuote(id);
        }
        if (ok != expected) withdrawMismatch++;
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
        if (amount == ONE) oks["releaseAtOne"]++;
        else if (amount == ONE - 1) oks["releaseBelowOne"]++;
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
            // A17: the admin never rules on a job where it is the customer or the operator.
            caller = vault.admin();
            expected = delivered && disputed && caller != j.customer && caller != j.operator;
            money = kind == RESOLVE_REFUND ? BACK : SETTLE;
            data = abi.encodeCall(JobVault.resolveDispute, (id, kind == RESOLVE_REFUND));
        } else if (kind == REFUND_OP || kind == REFUND_CUST || kind == REFUND_SAFE) {
            caller = kind == REFUND_OP ? _sender(j.operator) : (kind == REFUND_CUST ? j.customer : vault.admin());
            (expected, money) = (_refundOk(id, caller), BACK);
            data = abi.encodeCall(JobVault.refund, (id));
        } else if (kind <= CANCEL_SAFE) {
            caller = kind == CANCEL_CUST ? j.customer : (kind == CANCEL_OP ? _sender(j.operator) : vault.admin());
            expected = s == JobVault.JobStatus.Created;
            data = abi.encodeCall(JobVault.cancel, (id));
        } else {
            caller = kind == CANCEL_POSTED_CUST ? j.customer : vault.admin();
            expected = s == JobVault.JobStatus.Posted && (caller == j.customer || late);
            money = BACK;
            data = abi.encodeCall(JobVault.cancelPosted, (id));
        }
    }

    /// Who may refund, by the caller (the admin may also be a holder that is a party): the
    /// operator any live job; otherwise only an undelivered one, by the customer or the admin
    /// at or after the deadline, or (A15) by the customer on an idle claim: posted, still
    /// Funded, nothing released, and CLAIM_START_GRACE since the claim.
    function _refundOk(bytes32 id, address caller) internal view returns (bool) {
        JobVault.Job memory j = vault.getJob(id);
        JobVault.JobStatus s = j.status;
        bool delivered = s == JobVault.JobStatus.Delivered;
        if (s != JobVault.JobStatus.Funded && s != JobVault.JobStatus.InProgress && !delivered) return false;
        if (j.operator != address(0) && caller == j.operator) return true;
        if (delivered) return false;
        if ((caller == j.customer || caller == vault.admin()) && block.timestamp >= j.deadline) return true;
        return caller == j.customer && s == JobVault.JobStatus.Funded && _idleClaim(id);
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
        if (r == ONE) oks["settleAtOne"]++;
        else if (r == ONE - 1) oks["settleBelowOne"]++;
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
        if (r == ONE) oks["writeOffAtOne"]++;
        else if (r == ONE - 1) oks["writeOffBelowOne"]++;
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

    /// Paused or with the registry down, an ask and a release are refused (EnforcedPause first
    /// when paused; RegistryUnavailable for the ask when the registry reverts). With undecodable
    /// registry data the call reverts while decoding, so only the failure is checked.
    function _stressedNewRisk(bytes32 id, bool paused, bool junk) internal {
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
        if (paused) {
            if (bytes4(errAsk) != JobVault.EnforcedPause.selector) stressedWrongError++;
            if (bytes4(errRel) != JobVault.EnforcedPause.selector) stressedWrongError++;
        } else if (!junk && bytes4(errAsk) != AgentIdGate.RegistryUnavailable.selector) {
            stressedWrongError++;
        }
        _stressedEntry(id, j.customer, paused, junk);
    }

    function _identityFailure(bytes memory err) internal pure returns (bool) {
        return err.length == 0 || bytes4(err) == AgentIdGate.AgentIdRequired.selector
            || keccak256(err) == keccak256(abi.encodeWithSignature("Panic(uint256)", uint256(0x41)));
    }

    /// The pause covers every way in: createJob, postJob, fund and claimJob revert
    /// EnforcedPause before any other check. With only the registry down, they all fail
    /// (createJob and postJob with RegistryUnavailable when it reverts).
    function _stressedEntry(bytes32 id, address customer, bool paused, bool junk) internal {
        uint64 dl = uint64(block.timestamp + 1 days);
        vm.prank(holders[0]);
        (bool okC, bytes memory eC) = address(vault).call(
            abi.encodeCall(JobVault.createJob, (bytes32(++nonce), holders[4], holders[0], 2e18, 1e18, TERMS, dl))
        );
        vm.prank(holders[4]);
        (bool okP, bytes memory eP) =
            address(vault).call(abi.encodeCall(JobVault.postJob, (bytes32(++nonce), 2e18, 1e18, TERMS, dl)));
        vm.prank(customer);
        (bool okF, bytes memory eF) = address(vault).call(abi.encodeCall(JobVault.fund, (id)));
        vm.prank(holders[1]);
        (bool okL, bytes memory eL) = address(vault).call(abi.encodeCall(JobVault.claimJob, (id, TERMS)));
        if (okC || okP || okF || okL) stressedNewRisk++;
        if (paused) {
            bytes4 p = JobVault.EnforcedPause.selector;
            if (bytes4(eC) != p || bytes4(eP) != p || bytes4(eF) != p || bytes4(eL) != p) stressedWrongError++;
        } else if (!junk) {
            bytes4 u = AgentIdGate.RegistryUnavailable.selector;
            if (bytes4(eC) != u || bytes4(eP) != u) stressedWrongError++;
        } else {
            // The registry answered bytes that do not decode: createJob and postJob must fail at
            // the identity check, in the decoder (empty revert data, or Panic 0x41 when the junk
            // claims a huge string length) or with AgentIdRequired for an account whose balance
            // reads 0. Any other error (for example AllowanceNotExact) would mean the junk reply
            // got past the identity check.
            if (!_identityFailure(eC) || !_identityFailure(eP)) stressedWrongError++;
        }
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

    /// A16: only the operator, on a Funded or InProgress job, with an ask open and its current
    /// number. No pause, deadline or registry condition.
    function _withdrawOk(bytes32 id, address caller, uint8 askNo) internal view returns (bool) {
        JobVault.Job memory j = vault.getJob(id);
        if (j.customer == address(0) || j.operator == address(0) || caller != j.operator) return false;
        if (j.status != JobVault.JobStatus.Funded && j.status != JobVault.JobStatus.InProgress) return false;
        (uint128 openAsk,, uint8 asks) = vault.advances(id);
        return openAsk != 0 && askNo == asks;
    }

    /// fund, by the customer: not paused, still Created, before the deadline, a price within the
    /// cap as it is now, both parties still holding their snapshotted Agent IDs, and an
    /// allowance of exactly the price.
    function _fundOk(JobVault.Job memory j, uint256 allow) internal view returns (bool) {
        if (vault.paused() || j.status != JobVault.JobStatus.Created || block.timestamp >= j.deadline) return false;
        if (j.customerPayment > vault.maxJobPayment() || allow != j.customerPayment) return false;
        return _liveId(j.customer) == j.customerId && _liveId(j.operator) == j.operatorId;
    }

    /// claimJob: not paused, a caller with an Agent ID other than the customer's and a free
    /// claim slot, a Posted job before its deadline with a price within the cap as it is now,
    /// and a customer still holding its snapshotted Agent ID.
    function _claimOk(bytes32 id, address caller) internal view returns (bool) {
        if (vault.paused()) return false;
        uint256 callerId = _liveId(caller);
        JobVault.Job memory j = vault.getJob(id);
        if (callerId == 0 || j.status != JobVault.JobStatus.Posted || block.timestamp >= j.deadline) return false;
        if (j.customerPayment > vault.maxJobPayment() || callerId == j.customerId) return false;
        return _liveId(j.customer) == j.customerId && vault.activeClaims(callerId) < vault.MAX_ACTIVE_CLAIMS();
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
            if (pay > vault.maxJobPayment()) capBypass++;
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
        bool expected = _fundOk(j, allow);
        if (j.status == JobVault.JobStatus.Created && j.customerPayment > vault.maxJobPayment()) {
            oks["try.fundOverCap"]++; // the cap was lowered after the job was created
        }
        uint256 t0 = usdt.transferCount();
        vm.prank(j.customer);
        try vault.fund(id) {
            ok = true;
        } catch {}
        if (ok != expected) fundMismatch++;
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
            if (pay > vault.maxJobPayment()) capBypass++;
            if (usdt.allowance(cu, address(vault)) != 0) allowanceLeft++;
            if (noId) noIdMoves++;
        } catch {
            vm.prank(cu);
            usdt.approve(address(vault), 0);
        }
    }

    function _claim(bytes32 id, address caller) internal returns (bool ok) {
        bool noId = _liveId(caller) == 0;
        bool expected = _claimOk(id, caller);
        JobVault.Job memory j = vault.getJob(id);
        if (j.status == JobVault.JobStatus.Posted && j.customerPayment > vault.maxJobPayment()) {
            oks["try.claimOverCap"]++; // the cap was lowered after the job was posted
        }
        vm.prank(caller);
        try vault.claimJob(id, TERMS) {
            ok = true;
            oks["claimJob"]++;
            if (noId) noIdMoves++;
            if (vault.claimedAt(id) != block.timestamp) claimMismatch++;
        } catch {}
        if (ok != expected) claimMismatch++;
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

    /// The admin (when it is not a party), the wallet with no Agent ID, or a holder that is not
    /// a party to the job.
    function _stranger(JobVault.Job memory j, uint256 s) internal view returns (address a) {
        uint256 k = s % 3;
        if (k == 0) {
            a = vault.admin();
            return a != j.customer && a != j.operator ? a : NO_ID;
        }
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

    /// The Agent ID the gate sees: none when the balance is 0 or the handle is empty.
    function _liveId(address a) internal view returns (uint256) {
        if (registry.balanceOf(a) == 0) return 0;
        string memory hd = registry.handleOf(a);
        return bytes(hd).length == 0 ? 0 : uint256(keccak256(bytes(hd)));
    }

    function _released(bytes32 id) internal view returns (uint256) {
        (, uint128 r,) = vault.advances(id);
        return r;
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
    // erin starts one credit below the 10 USDT limit clamp (1.80 + 16 x 0.50 = 9.80).
    uint32 constant ERIN_CREDITS = 16;
    // gina starts one penalty above the 30% floor: one credit and one 1 USDT write-off give
    // 55% - 15% = 40%, and the next penalty takes her to the floor (saturating at 30%).
    uint32 constant GINA_CREDITS = 1;
    uint256 constant GINA_LOST = 1e18;
    uint256 bobId;
    uint256 erinId;
    uint256 ginaId;
    uint256[8] ids; // alice, bob, erin, gina, carol, dave, frank, someone-else

    function setUp() public override {
        super.setUp();
        registry.setHandle(OP4, "gina");
        bobId = _id("bob");
        erinId = _id("erin");
        ginaId = _id("gina");
        vault.setHistory(bobId, SEEDED_CREDITS, 0, 0);
        vault.setHistory(erinId, ERIN_CREDITS, 0, 0);
        vault.setHistory(ginaId, GINA_CREDITS, 1, 1, GINA_LOST);

        h = new JobVaultHandler(vault, usdt, registry);
        for (uint256 k; k < 8; ++k) ids[k] = h.idAt(k);

        bytes4[] memory s = new bytes4[](30);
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
        s[24] = JobVaultHandler.squeeze.selector;
        s[25] = JobVaultHandler.lastSecond.selector;
        s[26] = JobVaultHandler.withdraw.selector;
        s[27] = JobVaultHandler.idleClaim.selector;
        s[28] = JobVaultHandler.partyRuling.selector;
        s[29] = JobVaultHandler.adminMove.selector;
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
    /// Then the edges: expenses, releases one unit either side of 1 USDT, a squeezed cap
    /// (releaseBlocker 9), a re-rented handle and a balance that disagrees with the handle, the
    /// last second before the deadline, every posted-job ending, withdrawAsk, the idle-claim
    /// refund, a ruling by an admin that is a party, and the Safe's cap, handoff and pause
    /// moves. Every handler action is called at least once. The fuzzed runs then explore
    /// around it.
    function test_handlerExercisesMoneyPaths() public {
        // Carol accepts a release of at least 1 from each of four operators: three credits,
        // then her limit of three stops the fourth.
        h.fullCycle(0, 0, 3e18, 28, 0, 1.5e18, 1e18); // 0 alice: ask 1.50, decline suggesting 1.00, re-ask 1.00, release, accept
        h.fullCycle(1, 0, 3e18, 0, 0, 2e18, 0); //       1 bob (85%): ask 2.00, release, accept
        h.fullCycle(2, 0, 3e18, 0, 0, 1.5e18, 0); //     2 erin (85%, limit 9.80): her credit reaches the 10.00 clamp
        h.fullCycle(3, 0, 3e18, 1 << 14, 0, 0, 0); //    3 gina (40%): the whole cap, 1.20; accepted, no credit
        assertEq(vault.creditsGranted(_id("carol")), 3);
        assertEq(vault.acceptedJobs(_id("alice")), 1);
        assertEq(vault.acceptedJobs(bobId), SEEDED_CREDITS + 1);
        assertEq(vault.acceptedJobs(erinId), ERIN_CREDITS + 1);
        assertEq(vault.idLimit(erinId), vault.MAX_ID_LIMIT());
        assertEq(vault.acceptedJobs(ginaId), GINA_CREDITS);
        assertEq(vault.repaidJobs(_id("gina")), 1);
        assertEq(h.oks("creditCapHit"), 1);
        assertEq(h.oks("declineSuggest"), 1);
        assertEq(h.oks("reask"), 1);
        assertEq(_released(h.jobIds(1)), 2e18);

        // Write-offs: a partial release of 1.20 refunded by the operator (a penalty), and a
        // partial release of 0.60 refunded by a ruling (no penalty, headroom lost).
        h.fullCycle(2, 1, 3e18, 512, 4, 1.5e18, 1.2e18); // 4 erin with dave
        h.fullCycle(3, 2, 3e18, 512, 5, 1.2e18, 0.6e18); // 5 gina with frank
        assertEq(_released(h.jobIds(4)), 1.2e18);
        assertEq(_released(h.jobIds(5)), 0.6e18);
        assertEq(vault.penaltyJobs(erinId), 1);
        assertEq(vault.writtenOffJobs(ginaId), 2); // the seeded one and this one
        assertEq(vault.penaltyJobs(ginaId), 1); // still only the seeded one
        assertEq(vault.writtenOffPrincipal(ginaId), GINA_LOST + 0.6e18);
        assertEq(vault.advanceRate(ginaId), 4000);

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
        h.startAndDeliver(10, 1, 1);
        h.stressedExit(10, 2, 0);
        h.stressedExit(10, 3, 1);
        assertEq(uint8(vault.jobStatus(h.jobIds(10))), uint8(JobVault.JobStatus.Refunded));

        // Finalize with the registry down, at the exact end of the review period.
        h.createAndFund(3, 1, 3e18, 3e18, 1 days, 0); // 11 gina with dave
        h.negotiate(11, 0, 1e18, 0);
        h.startAndDeliver(11, 1, 1);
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
        h.startAndDeliver(15, 1, 1);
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
        h.startAndDeliver(22, 1, 1);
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

        _exercisesEdges();
        _exercisesNewMoves();
        _exercisesAdmin();

        // The actions no step above called, once each.
        h.decline(0, 0, 0);
        h.accept(0, 1);
        h.finalize(0, 1);
        h.disputeAndResolve(0, 4);
        h.refund(0, 3);
        h.cancel(0, 3);
        h.cancelPosted(0, 2);
        h.resolve(0, 2);
        h.creditRound(0, 3e18, 0);
        h.warp(1);
        string[30] memory actions = _actions();
        for (uint256 k; k < actions.length; ++k) {
            assertGt(h.calls(bytes32(bytes(actions[k]))), 0, actions[k]);
        }

        _checkAll();
        _summary();
    }

    /// Expenses, the 1 USDT line, a squeezed cap, identity changes, the last second and the
    /// posted-job endings.
    function _exercisesEdges() internal {
        // Expenses: job 10 records its whole budget; the same receipt is then refused (job 11).
        assertEq(h.oks("recordExpense"), 1);
        assertGt(h.oks("try.reusedReceipt"), 0);
        assertEq(vault.getJob(h.jobIds(10)).onchainExpenses, 3e18);

        // One base unit either side of 1 USDT: bob's whole cap meets a budget of 1.00 - 1 unit,
        // 1.00 and 1.00 + 1 unit.
        // (Earlier steps already released exactly 1.00 several times.)
        uint256 edge = (2 << 12) | (1 << 14);
        uint256 atOne = h.oks("releaseAtOne");
        uint256 writeOffsAtOne = h.oks("writeOffAtOne");
        h.fullCycle(1, 0, 3e18, edge, 4, 0, 0); // 1.00 - 1 unit, refunded by bob: no penalty
        h.fullCycle(1, 1, 3e18, edge | (1 << 22), 4, 0, 0); // 1.00, refunded by bob: a penalty
        h.fullCycle(1, 2, 3e18, edge | (2 << 22), 0, 0, 0); // 1.00 + 1 unit, accepted: a credit
        assertEq(h.oks("releaseBelowOne"), 1);
        assertEq(h.oks("releaseAtOne"), atOne + 1);
        assertEq(h.oks("writeOffBelowOne"), 1);
        assertEq(h.oks("writeOffAtOne"), writeOffsAtOne + 1);
        assertEq(vault.penaltyJobs(bobId), 2); // job 12's write-off of 1.00, and this one
        assertEq(vault.acceptedJobs(bobId), SEEDED_CREDITS + 3); // jobs 1 and 9, and this one

        // A cap squeezed below an open ask: gina (40%, headroom 0.70) asks her whole cap on one
        // job, then asks and releases it on another; the first ask's smallest release is now
        // above the cap (releaseBlocker 9), and both releases of it are refused.
        h.squeeze(3, 0, 1, 3e18, 1);
        assertEq(h.oks("releaseBlocker9"), 1);
        assertEq(vault.idHeadroom(ginaId), 0);

        // A lapsed handle re-rented by another wallet: alice's handle moves to bob's wallet,
        // which now carries alice's record, and a live job of alice's wallet still ends. Then
        // erin's balance and handle disagree, both ways.
        h.flipIdentity(0, 4);
        assertEq(vault.creditOf(h.holders(1)).agentId, _id("alice"));
        assertEq(vault.creditOf(h.holders(0)).agentId, 0);
        assertEq(h.oks("rerent"), 1);
        assertEq(h.oks("exitAfterRerent"), 1);
        h.flipIdentity(2, 5);
        assertEq(vault.creditOf(h.holders(2)).agentId, 0);
        h.flipIdentity(2, 6);
        assertEq(vault.creditOf(h.holders(2)).agentId, 0);
        h.flipIdentity(0, 0);
        h.flipIdentity(1, 0);
        h.flipIdentity(2, 0);
        assertEq(vault.creditOf(h.holders(2)).agentId, erinId);

        // The last second: erin's whole cap is released at deadline - 1; at the deadline the
        // delivery is refused and dave's timeout refund writes the release off.
        h.createAndFund(2, 1, 3e18, 3e18, 1 days, 0);
        uint256 ls = h.jobCount() - 1;
        h.lastSecond(ls, 1 << 14, 0, 0);
        assertEq(h.oks("releaseAtLastSecond"), 1);
        assertEq(uint8(vault.jobStatus(h.jobIds(ls))), uint8(JobVault.JobStatus.Refunded));
        assertGt(_released(h.jobIds(ls)), 1e18);

        // Posted jobs claimed by erin: finalized after the review period, settled by a ruling,
        // and never delivered, refunded at the deadline.
        h.postedCycle(2, 1, 3e18, 0, 5, 1e18, 0);
        h.postedCycle(2, 2, 3e18, 0, 6, 1e18, 0);
        h.postedCycle(2, 0, 3e18, 0, 7, 1e18, 0);
        uint256 n = h.jobCount();
        assertEq(uint8(vault.jobStatus(h.jobIds(n - 3))), uint8(JobVault.JobStatus.Accepted));
        assertEq(uint8(vault.jobStatus(h.jobIds(n - 2))), uint8(JobVault.JobStatus.Accepted));
        assertEq(uint8(vault.jobStatus(h.jobIds(n - 1))), uint8(JobVault.JobStatus.Refunded));
        assertEq(vault.activeClaims(erinId), 0);
    }

    /// withdrawAsk, the idle-claim refund and a ruling attempted by an admin that is a party.
    function _exercisesNewMoves() internal {
        // A16: bob asks his whole cap; the customer and a stale number cannot withdraw it; bob
        // does, and a release of it is refused. A second ask is withdrawn while the vault is
        // stopped; then a negotiation withdraws and asks again before the release.
        h.createAndFund(1, 1, 3e18, 3e18, 1 days, 0); // bob with dave
        uint256 w = h.jobCount() - 1;
        h.ask(w, 0, 0);
        h.withdraw(w, 16); // the customer
        h.withdraw(w, 288); // the operator, with a number that is not current
        assertEq(h.oks("withdrawAsk"), 0);
        h.withdraw(w, 0);
        assertEq(h.oks("withdrawAsk"), 1);
        h.release(w, 0, 0);
        assertEq(_released(h.jobIds(w)), 0);
        assertEq(vault.releasable(h.jobIds(w)).releaseBlocker, 8);
        h.ask(w, 0, 0);
        h.stressedExit(w, h.WITHDRAW(), 0);
        assertEq(h.stressedOks(h.WITHDRAW()), 1);
        (,, uint8 asks) = vault.advances(h.jobIds(w));
        assertEq(asks, 2);
        h.createAndFund(1, 2, 3e18, 3e18, 1 days, 0); // bob with frank
        h.negotiate(h.jobCount() - 1, 256 | (1 << 14), 0, 0);
        assertEq(h.oks("try.withdrawnRelease"), 1);
        assertGt(_released(h.jobIds(h.jobCount() - 1)), 0);

        // A15: dave's posts, claimed by erin unless she holds a claim (then gina): an idle claim
        // refunded at the end of the grace, and again while stopped; a claim with a release and
        // a claim with work started cannot be refunded by the customer before the deadline.
        h.idleClaim(2, 1, 3e18, 0);
        h.idleClaim(2, 1, 3e18, 3);
        h.idleClaim(2, 1, 3e18, 2);
        h.idleClaim(2, 1, 3e18, 1);
        assertEq(h.oks("idleClaimRefund"), 2);
        assertEq(h.oks("try.idleAfterRelease"), 1);
        assertEq(h.oks("try.idleAfterStart"), 1);

        // release() picks exactly 1.00 out of an open ask of erin's whole cap (1.65).
        h.createAndFund(2, 1, 3e18, 3e18, 1 days, 0); // erin with dave
        uint256 r1 = h.jobCount() - 1;
        h.ask(r1, 0, 0);
        uint256 atOne = h.oks("releaseAtOne");
        h.release(r1, 0, 6 * 500);
        assertEq(h.oks("try.releaseAtOne"), 1);
        assertEq(h.oks("releaseAtOne"), atOne + 1);
        assertEq(_released(h.jobIds(r1)), 1e18);

        // A17: a dispute is opened (bob with carol); the admin role goes to carol, whose ruling
        // reverts; back with the Safe, the ruling goes through.
        h.partyRuling(1, 0);
        assertEq(h.oks("try.partyRuling"), 1);
        assertEq(h.oks("adminTransferred"), 2);
        assertEq(vault.admin(), SAFE);
        assertEq(uint8(vault.jobStatus(h.jobIds(h.jobCount() - 1))), uint8(JobVault.JobStatus.Refunded));
    }

    /// The Safe's moves: the job cap lowered under a waiting job and restored, the role handed
    /// to a second Safe and back, a handoff cancelled, and a pause tried against every function.
    function _exercisesAdmin() internal {
        // Before lowering the cap to 2.00, alice creates a job for carol at the launch cap and
        // carol posts one at it; funding and claiming them must then revert JobTooLarge.
        uint256 waiting = h.jobCount();
        h.adminMove(0, (2e18 << 2) | 1);
        assertEq(vault.maxJobPayment(), 2e18);
        assertEq(h.jobCount(), waiting + 2);
        assertEq(h.oks("try.fundOverCap"), 1);
        assertEq(h.oks("try.claimOverCap"), 1);
        assertEq(uint8(vault.jobStatus(h.jobIds(waiting))), uint8(JobVault.JobStatus.Created));
        assertEq(uint8(vault.jobStatus(h.jobIds(waiting + 1))), uint8(JobVault.JobStatus.Posted));
        h.adminMove(0, 0); // back to the launch cap; the waiting job is then funded
        assertEq(vault.maxJobPayment(), h.launchCap());
        assertEq(uint8(vault.jobStatus(h.jobIds(waiting))), uint8(JobVault.JobStatus.Funded));
        h.adminMove(1, 1);
        assertEq(vault.admin(), h.SAFE2());
        h.adminMove(1, 0);
        assertEq(vault.admin(), SAFE);
        h.adminMove(2, 1);
        assertEq(vault.admin(), SAFE);
        assertEq(h.oks("adminTransferCancelled"), 1);
        h.adminMove(3, waiting);
        assertEq(h.oks("pauseSweep"), 1);
        assertFalse(vault.paused());
        assertEq(h.adminMismatch(), 0);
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
        invariant_expensesWithinBudget();
        invariant_adminMovesFollowTheRules();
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
            if (registry.balanceOf(a) == 0 || bytes(hd).length == 0) {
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
    ///    gina's seeded write-off (operator side only) is added to her expected record.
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
            uint256 seeded = id == ginaId ? 1 : 0;
            assertEq(
                vault.writtenOffPrincipal(id), lost[k] + seeded * GINA_LOST, "writtenOffPrincipal == the ID's refunded releases"
            );
            assertEq(vault.writtenOffJobs(id), jobsW[k] + seeded, "writtenOffJobs counts every write-off");
            assertEq(vault.penaltyJobs(id), pens[k] + seeded, "penaltyJobs counts write-offs of 1 USDT or more");
            assertEq(vault.customerSideWriteOffPrincipal(id), custLost[k], "customer-side principal");
            assertEq(vault.customerSideWriteOffJobs(id), custJobs[k], "customer-side write-off count");
            total += vault.writtenOffPrincipal(id);
            custTotal += vault.customerSideWriteOffPrincipal(id);
        }
        assertEq(vault.totalWrittenOff(), total - GINA_LOST, "totalWrittenOff == sum of writtenOffPrincipal");
        assertEq(custTotal, total - GINA_LOST, "both sides record the same principal");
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
    ///    (release, settlement) or customer (refund, cancelPosted). Neither Safe ever receives
    ///    any, whichever holds the admin role.
    function invariant_onlyCustomerReleases() public view {
        assertEq(h.wrongCallerReleases(), 0, "a release by someone other than the customer");
        assertEq(h.badPayee(), 0, "tokens left the vault to the wrong party");
        assertEq(h.badPayer(), 0, "tokens entered the vault from the wrong party");
        assertEq(usdt.balanceOf(SAFE), 0, "the Safe received tokens");
        assertEq(usdt.balanceOf(h.SAFE2()), 0, "the second Safe received tokens");
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            assertEq(h.paidRelease(id), _released(id), "paid early == released");
        }
    }

    /// 7. At most 3 asks per job; released is written at most once and never changes; an open
    ///    ask means nothing was released; a job never in the asking window has no asks. Every
    ///    ask, decline, withdrawal and release agreed with the model (stale numbers, wrong
    ///    callers, amounts, the window, identity, the cap).
    function invariant_askBounds() public view {
        assertEq(h.staleReleases(), 0, "a release against a stale ask number");
        assertEq(h.askMismatch(), 0, "requestAdvance disagrees with the model");
        assertEq(h.declineMismatch(), 0, "declineAdvance disagrees with the model");
        assertEq(h.withdrawMismatch(), 0, "withdrawAsk disagrees with the model");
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
    ///    received by operators (net of the seeded credits) == credited pairs, accepted <= repaid <=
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
            uint256 acc = vault.acceptedJobs(id) - _seededCredits(id);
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
            + usdt.balanceOf(SAFE) + usdt.balanceOf(h.SAFE2());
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

    /// 12. The Agent ID gate: a wallet with no Agent ID (balance 0 or no handle) never
    ///     creates, posts, funds, claims, asks or receives a release, and no ask or release goes
    ///     through for a party whose Agent ID changed since the job was bound. fund and
    ///     claimJob follow the model, and after a re-rent creditOf reports the ID's record.
    function invariant_gateHolds() public view {
        assertEq(h.noIdMoves(), 0, "a move by or for a wallet with no Agent ID");
        assertEq(h.identityBypass(), 0, "an ask or release after an identity change");
        assertEq(h.fundMismatch(), 0, "fund disagrees with the model");
        assertEq(h.claimMismatch(), 0, "claimJob disagrees with the model");
        assertEq(h.rerentMismatch(), 0, "creditOf after a re-rent is not the ID's record");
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
        assertFalse(registry.garbage());
    }

    /// Expenses (accounting only): every job's onchainExpenses is at most its budget and equals
    /// the sum of the expenses recorded on it; every receipt recorded is marked used; every
    /// recordExpense agreed with the model (caller, status, zero amount, zero or reused
    /// receipt, over the budget).
    function invariant_expensesWithinBudget() public view {
        assertEq(h.expenseMismatch(), 0, "recordExpense disagrees with the model");
        uint256 n = h.jobCount();
        for (uint256 i; i < n; ++i) {
            bytes32 id = h.jobIds(i);
            JobVault.Job memory j = vault.getJob(id);
            assertLe(j.onchainExpenses, j.maxOperatingBudget, "expenses over the budget");
            assertEq(j.onchainExpenses, h.ghostExpenses(id), "expenses == the sum recorded");
        }
        uint256 r = h.receiptCount();
        for (uint256 k; k < r; ++k) {
            assertTrue(vault.usedReceiptHashes(h.receipts(k)), "a recorded receipt is not marked used");
        }
    }

    /// The Safe's moves: the job cap stays within [2, 20] USDT and no job was created or posted
    /// above it; only the admin sets the cap, pauses or starts a handoff; a handoff completes
    /// only after the delay and only by the pending admin; a cancelled handoff leaves nothing
    /// pending; no admin rules on a dispute where it is a party. The admin is always one of
    /// the two Safes or a holder, and nothing is left pending between actions.
    function invariant_adminMovesFollowTheRules() public view {
        assertEq(h.adminMismatch(), 0, "an admin move broke its rules");
        assertEq(h.capBypass(), 0, "a job above the cap");
        uint256 cap = vault.maxJobPayment();
        assertGe(cap, vault.MIN_JOB_PAYMENT());
        assertLe(cap, vault.MAX_JOB_PAYMENT());
        address adm = vault.admin();
        bool known = adm == SAFE || adm == h.SAFE2();
        for (uint256 k; k < 7; ++k) {
            if (adm == h.holders(k)) known = true;
        }
        assertTrue(known, "an unknown admin");
        assertEq(vault.pendingAdmin(), address(0), "a handoff left pending");
        assertEq(vault.adminTransferAcceptableAt(), 0);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Helpers and the run summary
    // ─────────────────────────────────────────────────────────────────────

    function _released(bytes32 id) internal view returns (uint256) {
        (, uint128 r,) = vault.advances(id);
        return r;
    }

    function _seededCredits(uint256 id) internal view returns (uint256) {
        if (id == bobId) return SEEDED_CREDITS;
        if (id == erinId) return ERIN_CREDITS;
        if (id == ginaId) return GINA_CREDITS;
        return 0;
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

    function _actions() internal pure returns (string[30] memory) {
        return [
            "createAndFund", "fund", "postJobFor", "claim", "ask", "decline", "release", "negotiate",
            "startAndDeliver", "accept", "finalize", "disputeAndResolve", "refund", "cancel", "cancelPosted",
            "fullCycle", "postedCycle", "flipIdentity", "stressedExit", "donate", "warp", "warpToEdge", "resolve",
            "creditRound", "squeeze", "lastSecond", "withdraw", "idleClaim", "partyRuling", "adminMove"
        ];
    }

    function _summary() internal view {
        string[30] memory actions = _actions();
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

        string[31] memory edges = [
            "withdrawAsk", "withdrawLapsed", "recordExpense", "releaseAtOne", "releaseBelowOne", "settleAtOne",
            "settleBelowOne", "writeOffAtOne", "writeOffBelowOne", "releaseBlocker9", "releaseAtLastSecond",
            "idleClaimRefund", "rerent", "exitAfterRerent", "setMaxJobPayment", "adminTransferred",
            "adminTransferCancelled", "pauseSweep", "try.releaseAtOne", "try.releaseBelowOne", "try.fundOverCap",
            "try.claimOverCap", "try.staleWithdraw", "try.wrongCallerWithdraw", "try.withdrawnRelease",
            "try.reusedReceipt", "try.overBudgetExpense", "try.idleBeforeGrace", "try.idleAfterStart",
            "try.idleAfterRelease", "try.partyRuling"
        ];
        console2.log("== edges reached (try.* = must-fail attempts made) ==");
        for (uint256 k; k < edges.length; ++k) console2.log(edges[k], h.oks(bytes32(bytes(edges[k]))));

        string[15] memory stressed = [
            "acceptDelivery", "finalizeDelivery", "dispute", "resolveRefund", "resolveSettle", "refundByOperator",
            "refundByCustomer", "refundBySafe", "cancelByCustomer", "cancelByOperator", "cancelBySafe",
            "cancelPostedByCustomer", "cancelPostedBySafe", "declineAdvance", "withdrawAsk"
        ];
        console2.log("== exits, declines and withdrawals that succeeded while stopped ==");
        for (uint256 k; k < stressed.length; ++k) console2.log(stressed[k], h.stressedOks(k));
        console2.log("jobs, released now, written off", h.jobCount(), vault.totalOutstanding(), vault.totalWrittenOff());
    }
}

/// The same campaign with the job cap at the bytecode ceiling of 20 USDT, so a single release can
/// reach the 10 USDT limit clamp (erin starts at 9.80 and 85%).
/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 100
/// forge-config: default.invariant.show-metrics = true
contract InvariantsWideCapTest is InvariantsTest {
    function _maxJob() internal pure override returns (uint256) {
        return 20e18;
    }
}
