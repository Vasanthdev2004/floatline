// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {AgentIdGate} from "./AgentIdGate.sol";
import {IERC20Decimals} from "./interfaces.sol";

/// @title JobVault — customer escrow, customer-released advances and Agent ID credit
/// @notice Holds a customer's payment per job. The operator may ask the customer to release
///         part of that escrowed price early. Only the customer can release it, in its own
///         transaction, and the contract caps the release by the operator's Agent ID record:
///         min(price x the record's rate, the Agent ID's remaining limit, the job's budget).
///         At settlement the operator receives the rest of the price. If the operator does not
///         deliver, the customer can get back only what is still in escrow; the released amount
///         is written off against the operator's Agent ID and nobody reimburses the customer.
///         The contract cannot take money back from a wallet. Nothing here guarantees the work
///         or any repayment. Floatline charges no protocol fee; each user pays BSC network gas.
/// @dev Both parties must hold distinct Agent IDs, and their IDs are snapshotted on the job.
///      Job IDs are derived, expense receipts are single-use, and only the operator named on a
///      job can create it. A job starts one of two ways: the operator creates it for a named
///      customer, who then funds it; or the customer posts it already funded and any other
///      Agent ID holder claims it. A delivery opens a review window in which the customer
///      accepts or disputes. The pause blocks only new risk (new jobs, funding, claims, asks and
///      releases): every exit, every decline and every withdrawn ask stays open. Credit is kept per Agent ID with
///      the formulas below, so a write-off follows the Agent ID, not the wallet.
contract JobVault is AgentIdGate, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // Posted is last so the numbers of the original statuses never change.
    enum JobStatus { Created, Funded, InProgress, Delivered, Accepted, Refunded, Cancelled, Posted }

    struct Job {
        address customer;
        address operator;
        uint256 customerPayment;
        uint256 maxOperatingBudget;
        uint256 onchainExpenses;
        bytes32 termsHash;
        bytes32 deliveryHash;
        uint64 deadline;
        JobStatus status;
        uint256 customerId;
        uint256 operatorId;
    }

    /// The early release on one job. At most one release per job, written once.
    struct Advance {
        uint128 openAsk;   // amount of the open ask; 0 = no ask open
        uint128 released;  // amount released early; 0 = none
        uint8 asks;        // asks made on this job, at most MAX_ASKS
    }

    /// Everything creditOf returns, for one Agent ID. Field order and types match
    /// IFloatlineCredit.Credit exactly; the ABI depends on it.
    struct Credit {
        uint256 agentId;
        uint16 rateBps;
        uint256 grossLimit;
        uint256 headroom;
        uint32 creditedRepayments;
        uint32 writeOffs;
        uint256 outstanding;
        uint256 lostPrincipal;
    }

    /// What releasable returns: the cap right now and its three terms, the range a release of
    /// the open ask may take now, and why no ask or no release is possible (0 = possible now).
    struct AdvanceQuote {
        uint256 cap;           // min(byRate, headroom, budget): the largest ask or release allowed now
        uint256 byRate;        // floor(price x rateBps / 10000)
        uint256 headroom;      // idHeadroom(operatorId)
        uint256 budget;        // the job's maxOperatingBudget
        uint16 rateBps;        // advanceRate(operatorId)
        uint8 asks;
        uint256 openAsk;
        uint256 released;
        uint256 minRelease;    // max(MIN_ADVANCE, ceil(openAsk x 25%)); 0 when no release is possible
        uint256 maxRelease;    // min(openAsk, cap); 0 when no release is possible
        uint8 askBlocker;      // 0 = an ask is possible now
        uint8 releaseBlocker;  // 0 = a release of the open ask is possible now
    }

    // ── Bytecode limits (18-decimal USDT) ──
    uint256 public constant MIN_JOB_PAYMENT = 2e18;   // 2.00 USDT
    uint256 public constant MAX_JOB_PAYMENT = 20e18;  // 20.00 USDT, hard ceiling on maxJobPayment
    uint256 public constant MIN_DEADLINE_DELAY = 1 hours;
    uint256 public constant MAX_DEADLINE_DELAY = 7 days;
    uint256 public constant REVIEW_PERIOD = 3 days;
    uint256 public constant ADMIN_TRANSFER_DELAY = 2 days;
    uint256 public constant MAX_ACTIVE_CLAIMS = 1;  // claimed, unfinished posted jobs per Agent ID
    // After this long from the claim, the customer may refund a claimed posted job that the
    // operator never started (no startWork) and drew nothing on (no release).
    uint256 public constant CLAIM_START_GRACE = 1 hours;
    // The fifth word of a posted job's ID preimage, so it can never equal a created job's ID.
    bytes32 private constant POSTED_TAG = keccak256("floatline.posted-job");

    // ── Rate curve ──
    uint16 public constant BASE_BPS = 5000;     // 50%
    uint16 public constant GROWTH_BPS = 500;    // +5 points per credited settlement
    uint16 public constant PENALTY_BPS = 1500;  // -15 points per penalty (a write-off of at least 1 USDT)
    uint16 public constant FLOOR_BPS = 3000;    // 30%
    uint16 public constant CAP_BPS = 8500;      // 85%

    // ── Per-ID limit and amounts (18-decimal USDT) ──
    uint256 public constant STARTER_LIMIT = 1.8e18;  // 1.80 USDT starting limit per Agent ID
    uint256 public constant LIMIT_STEP = 0.5e18;
    uint256 public constant MAX_ID_LIMIT = 10e18;
    uint256 public constant MIN_ADVANCE = 0.1e18;          // smallest ask, suggestion or release
    uint256 public constant MIN_CREDIT_PRINCIPAL = 1e18;   // smaller releases get no credit and no penalty
    uint32 public constant PAIR_CREDIT_CAP = 1;            // credits per operator-customer pair, lifetime
    uint8 public constant MAX_ASKS = 3;                    // asks per job, replacements and withdrawn asks included
    uint16 public constant MIN_RELEASE_BPS = 2500;         // a partial release is at least 25% of the ask
    uint32 public constant MAX_CREDITS_GRANTED = 3;        // credits one customer ID can grant, lifetime

    IERC20 public immutable asset;
    address public admin;
    address public pendingAdmin;
    uint64 public adminTransferAcceptableAt; // 0 = no transfer pending

    bool public paused;               // blocks new risk only; never an exit or a decline
    uint256 public maxJobPayment;     // 0 = never set
    uint256 public totalEscrowed;     // sum over live jobs of (price - released)
    uint256 public totalOutstanding;  // sum of released on live jobs
    uint256 public totalWrittenOff;   // lifetime released amounts written off

    mapping(bytes32 => Job) public jobs;
    mapping(bytes32 => uint64) public deliveredAt;    // 0 = not delivered
    mapping(bytes32 => bool) public disputed;
    mapping(bytes32 => uint64) public terminalAt;     // settle or refund time; 0 = live
    mapping(bytes32 => bool) public usedReceiptHashes;
    mapping(uint256 => uint256) public settledJobs;   // operator Agent ID -> settled job count
    mapping(bytes32 => bool) public posted;           // posted by the customer for anyone to claim
    mapping(uint256 => uint256) public activeClaims;  // operator Agent ID -> claimed posted jobs still live
    mapping(bytes32 => uint64) public claimedAt;      // posted job -> claim time; 0 = unclaimed, or a created job

    mapping(bytes32 => Advance) public advances;      // getter: (openAsk, released, asks)

    // ── Credit, keyed by Agent ID ──
    mapping(uint256 => uint32) public acceptedJobs;            // credited settlements
    mapping(uint256 => uint32) public repaidJobs;              // settlements of jobs with a release
    mapping(uint256 => uint32) public writtenOffJobs;          // every write-off, any size
    mapping(uint256 => uint32) public penaltyJobs;             // write-offs of >= 1 USDT; the rate's only write-off input
    mapping(uint256 => uint256) public writtenOffPrincipal;    // all written-off releases, any size
    mapping(uint256 => uint256) public idOutstanding;          // released on this ID's live jobs
    mapping(uint256 => mapping(uint256 => uint32)) public pairCredited;  // operatorId => customerId => credits
    mapping(uint256 => uint32) public customerSideWriteOffJobs;          // any size
    mapping(uint256 => uint256) public customerSideWriteOffPrincipal;
    mapping(uint256 => uint32) public creditsGranted;          // credits this ID gave as a customer

    // ── Events ──
    event JobCreated(bytes32 indexed jobId, address indexed customer, address indexed operator, uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline);
    event JobPosted(bytes32 indexed jobId, address indexed customer, uint256 indexed customerId, uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline);
    event JobClaimed(bytes32 indexed jobId, address indexed operator, uint256 indexed operatorId);
    event JobIdentityBound(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId);
    event JobFunded(bytes32 indexed jobId, uint256 amount);
    event WorkStarted(bytes32 indexed jobId);
    event ExpenseRecorded(bytes32 indexed jobId, uint256 amount, bytes32 receiptHash);
    event DeliverySubmitted(bytes32 indexed jobId, bytes32 deliveryHash);
    event JobSettled(bytes32 indexed jobId, uint256 releasedEarly, uint256 operatorNet);
    event SettlementRecorded(bytes32 indexed jobId, bool explicitCustomerAcceptance);
    event JobRefunded(bytes32 indexed jobId, uint256 customerAmount);
    event JobCancelled(bytes32 indexed jobId);
    event DeliveryDisputed(bytes32 indexed jobId);
    event DisputeResolved(bytes32 indexed jobId, bool refunded);
    event AdvanceRequested(bytes32 indexed jobId, uint256 indexed operatorId, uint8 askNo, uint256 amount, uint256 cap, uint16 rateBps, bytes32 noteHash);
    event AdvanceDeclined(bytes32 indexed jobId, uint256 indexed customerId, uint8 askNo, uint256 asked, uint256 suggested, bytes32 noteHash);
    event AdvanceWithdrawn(bytes32 indexed jobId, uint256 indexed operatorId, uint8 askNo, uint256 amount);
    event AdvanceReleased(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, uint8 askNo, uint256 amount, uint256 cap, uint16 rateBps, bytes32 noteHash);
    event AdvanceSettled(bytes32 indexed jobId, uint256 indexed operatorId, uint256 amount);
    event AdvanceWrittenOff(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, uint256 amount, bool penalty);
    event CreditRepaymentRecorded(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, bool credited);
    event CustomerSideWriteOffRecorded(bytes32 indexed jobId, uint256 indexed customerId, uint256 principal);
    event RateChanged(uint256 indexed agentId, uint16 newRateBps);
    event PauseSet(bool paused);
    event MaxJobPaymentSet(uint256 maxJobPayment);
    event AdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin, uint64 acceptableAt);
    event AdminTransferCancelled();
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    // ── Errors ──
    error InvalidStatus();
    error NotAuthorized();
    error OverBudget();
    error AlreadyFunded();
    error JobExists();
    error UnknownJob();
    error ZeroAddress();
    error ZeroAmount();
    error ZeroHash();
    error EnforcedPause();
    error CapNotSet();
    error JobTooLarge();
    error NotPendingAdmin();
    error AdminTransferTimelocked();
    error ReviewPeriodOpen();
    error ReviewPeriodOver();
    error AlreadyDisputed();
    error NotDisputed();
    // ── Errors: identity and limits ──
    error IdentityMismatch(address account);
    error SameAgentId();
    error JobTooSmall();
    error InvalidDeadline();
    error JobDeadlinePassed();
    error ReceiptAlreadyUsed();
    error InvalidAssetDecimals();
    error TermsMismatch();
    error ClaimLimit();
    // ── Errors: early release ──
    error NoOpenAsk();
    error StaleAsk();
    error AboveAsk();
    error AskLimit();
    error DuplicateAdvance();
    error AdvanceTooSmall();
    error ReleaseTooSmall(uint256 minimum);
    error SuggestionNotLower();
    error OverAdvanceCap(uint256 cap);
    error AllowanceNotExact(uint256 allowance, uint256 price);

    constructor(address asset_, address registry_, address admin_) AgentIdGate(registry_) {
        if (asset_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (IERC20Decimals(asset_).decimals() != 18) revert InvalidAssetDecimals();
        asset = IERC20(asset_);
        admin = admin_;
        paused = true; // nothing runs until the Safe caps and unpauses
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAuthorized();
        _;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Admin
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Emergency stop for new risk: createJob, fund, postJob, claimJob, requestAdvance
    ///         and releaseAdvance. Every exit, every decline and withdrawAsk stay open.
    /// @dev Unpausing needs the job cap set, so a half-configured vault cannot take money.
    function setPaused(bool value) external onlyAdmin {
        if (!value && maxJobPayment == 0) revert CapNotSet();
        paused = value;
        emit PauseSet(value);
    }

    /// @notice Set the per-job escrow ceiling, within [MIN_JOB_PAYMENT, MAX_JOB_PAYMENT].
    function setMaxJobPayment(uint256 value) external onlyAdmin {
        if (value < MIN_JOB_PAYMENT) revert JobTooSmall();
        if (value > MAX_JOB_PAYMENT) revert JobTooLarge();
        maxJobPayment = value;
        emit MaxJobPaymentSet(value);
    }

    /// @notice Start a two-step admin handoff; the new admin accepts after ADMIN_TRANSFER_DELAY.
    ///         Transferring to the current admin cancels.
    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        if (newAdmin == admin) {
            pendingAdmin = address(0);
            adminTransferAcceptableAt = 0;
            emit AdminTransferCancelled();
            return;
        }
        uint64 acceptableAt = uint64(block.timestamp + ADMIN_TRANSFER_DELAY);
        pendingAdmin = newAdmin;
        adminTransferAcceptableAt = acceptableAt;
        emit AdminTransferStarted(admin, newAdmin, acceptableAt);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin || msg.sender == address(0)) revert NotPendingAdmin();
        if (block.timestamp < adminTransferAcceptableAt) revert AdminTransferTimelocked();
        emit AdminTransferred(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
        adminTransferAcceptableAt = 0;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Creation and funding
    // ─────────────────────────────────────────────────────────────────────

    /// @notice The operator registers a job for a named customer. Both must hold Agent IDs,
    ///         and they must be different IDs.
    /// @dev Check order: the pause (EnforcedPause); then a caller that is not the named
    ///      `operator` gets NotAuthorized before the registry is read, whether or not it holds an
    ///      Agent ID; then a caller with no Agent ID gets AgentIdRequired(caller); then the
    ///      customer (ZeroAddress, AgentIdRequired(customer)), SameAgentId, the terms and
    ///      JobExists.
    function createJob(
        bytes32 jobSalt,
        address customer,
        address operator,
        uint256 customerPayment,
        uint256 maxOperatingBudget,
        bytes32 termsHash,
        uint64 deadline
    ) external returns (bytes32 jobId) {
        if (paused) revert EnforcedPause();
        if (msg.sender != operator) revert NotAuthorized();
        uint256 operatorId = _requireAgentId(msg.sender);
        if (customer == address(0)) revert ZeroAddress();
        uint256 customerId = _requireAgentId(customer);
        if (operatorId == customerId) revert SameAgentId();
        _checkTerms(customerPayment, maxOperatingBudget, termsHash, deadline);

        jobId = deriveJobId(operator, jobSalt);
        if (jobs[jobId].customer != address(0)) revert JobExists();

        jobs[jobId] = Job({
            customer: customer,
            operator: operator,
            customerPayment: customerPayment,
            maxOperatingBudget: maxOperatingBudget,
            onchainExpenses: 0,
            termsHash: termsHash,
            deliveryHash: bytes32(0),
            deadline: deadline,
            status: JobStatus.Created,
            customerId: customerId,
            operatorId: operatorId
        });

        emit JobCreated(jobId, customer, operator, customerPayment, maxOperatingBudget, termsHash, deadline);
        emit JobIdentityBound(jobId, operatorId, customerId);
    }

    /// @notice The customer escrows the full price. The customer's allowance to this vault must
    ///         equal the price exactly, so it is 0 after the pull.
    function fund(bytes32 jobId) external nonReentrant {
        if (paused) revert EnforcedPause();
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer) revert NotAuthorized();
        if (j.status == JobStatus.Funded) revert AlreadyFunded();
        if (j.status != JobStatus.Created) revert InvalidStatus();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        uint256 amount = j.customerPayment;
        if (amount > maxJobPayment) revert JobTooLarge(); // the cap may have been lowered since creation
        _checkLiveIdentity(j);

        j.status = JobStatus.Funded;
        totalEscrowed += amount;
        emit JobFunded(jobId, amount);

        uint256 allowed = asset.allowance(msg.sender, address(this));
        if (allowed != amount) revert AllowanceNotExact(allowed, amount);
        asset.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice The customer posts a job that any other Agent ID holder can claim, and escrows
    ///         the full price now. The customer's allowance to this vault must equal the price
    ///         exactly, so it is 0 after the pull.
    /// @dev Same limits as createJob. The job ID is derived from the customer and the salt with
    ///      a tag, so it can never collide with a created job's ID.
    function postJob(
        bytes32 jobSalt,
        uint256 customerPayment,
        uint256 maxOperatingBudget,
        bytes32 termsHash,
        uint64 deadline
    ) external nonReentrant returns (bytes32 jobId) {
        if (paused) revert EnforcedPause();
        uint256 customerId = _requireAgentId(msg.sender);
        _checkTerms(customerPayment, maxOperatingBudget, termsHash, deadline);

        jobId = derivePostedJobId(msg.sender, jobSalt);
        if (jobs[jobId].customer != address(0)) revert JobExists();

        jobs[jobId] = Job({
            customer: msg.sender,
            operator: address(0),
            customerPayment: customerPayment,
            maxOperatingBudget: maxOperatingBudget,
            onchainExpenses: 0,
            termsHash: termsHash,
            deliveryHash: bytes32(0),
            deadline: deadline,
            status: JobStatus.Posted,
            customerId: customerId,
            operatorId: 0
        });
        posted[jobId] = true;
        totalEscrowed += customerPayment;

        emit JobPosted(jobId, msg.sender, customerId, customerPayment, maxOperatingBudget, termsHash, deadline);

        uint256 allowed = asset.allowance(msg.sender, address(this));
        if (allowed != customerPayment) revert AllowanceNotExact(allowed, customerPayment);
        asset.safeTransferFrom(msg.sender, address(this), customerPayment);
    }

    /// @notice Any Agent ID holder other than the customer takes a posted job. From here it is
    ///         a funded job like any other. The caller passes the terms hash it checked, so it
    ///         can only claim the terms it read. One Agent ID holds at most MAX_ACTIVE_CLAIMS
    ///         claimed jobs that have not ended. If the operator does not call startWork and
    ///         nothing is released, the customer may refund the job CLAIM_START_GRACE after the
    ///         claim (see refund).
    /// @dev Check order: the pause (EnforcedPause); then a caller with no Agent ID gets
    ///      AgentIdRequired(caller) before the job is looked at.
    function claimJob(bytes32 jobId, bytes32 termsHash) external {
        if (paused) revert EnforcedPause();
        uint256 operatorId = _requireAgentId(msg.sender);
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (j.status != JobStatus.Posted) revert InvalidStatus();
        if (termsHash != j.termsHash) revert TermsMismatch();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        if (j.customerPayment > maxJobPayment) revert JobTooLarge(); // the cap may have been lowered since posting
        if (operatorId == j.customerId) revert SameAgentId();
        if (_requireAgentId(j.customer) != j.customerId) revert IdentityMismatch(j.customer);
        if (activeClaims[operatorId] >= MAX_ACTIVE_CLAIMS) revert ClaimLimit();

        activeClaims[operatorId] += 1;
        claimedAt[jobId] = uint64(block.timestamp);
        j.operator = msg.sender;
        j.operatorId = operatorId;
        j.status = JobStatus.Funded;

        emit JobClaimed(jobId, msg.sender, operatorId);
        emit JobIdentityBound(jobId, operatorId, j.customerId);
        emit JobFunded(jobId, j.customerPayment);
    }

    /// @notice Withdraw a posted job that nobody has claimed: the full escrow goes back to the
    ///         customer. The customer can do this at any time, the admin only after the
    ///         deadline. Either way the money goes only to the customer.
    /// @dev An exit: works while paused and never reads the registry.
    function cancelPosted(bytes32 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        // forge-lint: disable-next-line(block-timestamp)
        bool timedOut = msg.sender == admin && block.timestamp >= j.deadline;
        if (msg.sender != j.customer && !timedOut) revert NotAuthorized();
        if (j.status != JobStatus.Posted) revert InvalidStatus();

        uint256 amount = j.customerPayment;
        address customer = j.customer;
        j.status = JobStatus.Cancelled;
        terminalAt[jobId] = uint64(block.timestamp);
        totalEscrowed -= amount;
        emit JobCancelled(jobId);

        asset.safeTransfer(customer, amount);
    }

    /// @dev The limits every new job meets, created or posted.
    function _checkTerms(uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline)
        private
        view
    {
        uint256 cap = maxJobPayment;
        if (cap == 0) revert CapNotSet();
        if (customerPayment < MIN_JOB_PAYMENT) revert JobTooSmall();
        if (customerPayment > cap) revert JobTooLarge();
        if (maxOperatingBudget > customerPayment) revert OverBudget();
        if (termsHash == bytes32(0)) revert ZeroHash();
        // forge-lint: disable-next-line(block-timestamp)
        if (deadline < block.timestamp + MIN_DEADLINE_DELAY || deadline > block.timestamp + MAX_DEADLINE_DELAY) {
            revert InvalidDeadline();
        }
    }

    /// @dev Both parties still hold the Agent IDs that were snapshotted at creation.
    function _checkLiveIdentity(Job storage j) private view {
        if (_requireAgentId(j.customer) != j.customerId) revert IdentityMismatch(j.customer);
        if (_requireAgentId(j.operator) != j.operatorId) revert IdentityMismatch(j.operator);
        // Snapshots differ by construction (createJob), so equal live IDs cannot both match.
    }

    // ─────────────────────────────────────────────────────────────────────
    // Early release: ask, decline, release
    //
    //   The asking window is: job Funded or InProgress, and now < deadline. Only the operator
    //   asks or withdraws its ask; only the customer declines or releases. Every answer and
    //   every withdrawal names the current ask number.
    // ─────────────────────────────────────────────────────────────────────

    /// @notice The operator asks the customer to release part of the escrowed price now. Moves
    ///         no money. A new ask replaces any open one, whose number then goes stale.
    /// @param amount At least MIN_ADVANCE and at most the job's current cap (see releasable).
    /// @param noteHash keccak256 of a published note file, or 0 for no note.
    /// @return askNo This ask's number on the job, 1..MAX_ASKS.
    /// @dev The check order is part of the spec: a caller with no Agent ID gets
    ///      AgentIdRequired(caller) before anything else (after the pause).
    function requestAdvance(bytes32 jobId, uint256 amount, bytes32 noteHash) external returns (uint8 askNo) {
        if (paused) revert EnforcedPause();
        uint256 callerId = _requireAgentId(msg.sender);
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        uint256 op = j.operatorId;
        if (callerId != op) revert IdentityMismatch(msg.sender);
        if (_requireAgentId(j.customer) != j.customerId) revert IdentityMismatch(j.customer);
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) revert InvalidStatus();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        Advance storage a = advances[jobId];
        if (a.released != 0) revert DuplicateAdvance();
        if (a.asks >= MAX_ASKS) revert AskLimit();
        if (amount < MIN_ADVANCE) revert AdvanceTooSmall();
        (uint256 cap, uint16 rate) = _advanceCap(j);
        if (amount > cap) revert OverAdvanceCap(cap);

        askNo = a.asks + 1;
        a.asks = askNo;
        a.openAsk = SafeCast.toUint128(amount);
        emit AdvanceRequested(jobId, op, askNo, amount, cap, rate, noteHash);
    }

    /// @notice The customer declines the open ask. Moves no money; the operator may ask again.
    /// @param askNo The ask being answered; must be the current one.
    /// @param suggested 0 for a plain decline, or a lower figure the customer would release
    ///        (at least MIN_ADVANCE, below the ask). Non-binding: it commits no one.
    /// @dev No pause, deadline or registry check, so a decline works paused, after the deadline
    ///      and with the registry down.
    function declineAdvance(bytes32 jobId, uint8 askNo, uint256 suggested, bytes32 noteHash) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer) revert NotAuthorized();
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) revert InvalidStatus();
        Advance storage a = advances[jobId];
        uint256 asked = a.openAsk;
        if (asked == 0) revert NoOpenAsk();
        if (askNo != a.asks) revert StaleAsk();
        if (suggested != 0) {
            if (suggested < MIN_ADVANCE) revert AdvanceTooSmall();
            if (suggested >= asked) revert SuggestionNotLower();
        }

        a.openAsk = 0;
        emit AdvanceDeclined(jobId, j.customerId, askNo, asked, suggested, noteHash);
    }

    /// @notice The operator withdraws its own open ask. Moves no money. The withdrawn ask still
    ///         counts toward MAX_ASKS; the operator may ask again while asks are left.
    /// @param askNo The ask being withdrawn; must be the current one.
    /// @dev No pause, deadline or registry check, like declineAdvance, so a withdrawal works
    ///      paused, after the deadline and with the registry down.
    function withdrawAsk(bytes32 jobId, uint8 askNo) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) revert InvalidStatus();
        Advance storage a = advances[jobId];
        uint256 asked = a.openAsk;
        if (asked == 0) revert NoOpenAsk();
        if (askNo != a.asks) revert StaleAsk();

        a.openAsk = 0;
        emit AdvanceWithdrawn(jobId, j.operatorId, askNo, asked);
    }

    /// @notice The customer releases the open ask, or part of it, from this job's escrow to the
    ///         operator. This is the only way escrow leaves before the job ends, and the job's
    ///         one release.
    /// @param askNo The ask being answered; must be the current one.
    /// @param amount From max(MIN_ADVANCE, ceil(25% of the ask)) up to the ask, and at most the
    ///        cap recomputed now. Less than the ask is a counter paid in cash.
    /// @dev Pays from the vault's own balance: no transferFrom and no allowance.
    function releaseAdvance(bytes32 jobId, uint8 askNo, uint256 amount, bytes32 noteHash) external nonReentrant {
        if (paused) revert EnforcedPause();
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer) revert NotAuthorized();
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) revert InvalidStatus();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        Advance storage a = advances[jobId];
        {
            uint256 ask = a.openAsk;
            if (ask == 0) revert NoOpenAsk(); // also covers "already released": no ask follows a release
            if (askNo != a.asks) revert StaleAsk();
            if (amount > ask) revert AboveAsk();
            uint256 minRelease = _minRelease(ask);
            if (amount < minRelease) revert ReleaseTooSmall(minRelease);
        }
        _checkLiveIdentity(j);
        // Recomputed now: a release on another job or a write-off may have lowered it since the ask.
        (uint256 cap, uint16 rate) = _advanceCap(j);
        if (amount > cap) revert OverAdvanceCap(cap);

        uint256 op = j.operatorId;
        a.openAsk = 0;
        a.released = SafeCast.toUint128(amount);
        idOutstanding[op] += amount;
        totalOutstanding += amount;
        totalEscrowed -= amount;
        emit AdvanceReleased(jobId, op, j.customerId, askNo, amount, cap, rate, noteHash);

        asset.safeTransfer(j.operator, amount);
    }

    /// @notice The cap on this job right now and its three terms, the range a release of the
    ///         open ask may take now, and the reason no ask or no release is possible, if any.
    ///         Never reverts and never reads the registry, so a changed identity is not seen
    ///         here (an ask or release with one still reverts).
    /// @dev Each blocker is the earliest code that applies; 0 means possible now.
    ///      askBlocker: 1 unknown job; 2 not Funded or InProgress; 3 deadline passed; 4 already
    ///      released; 5 MAX_ASKS asks used; 6 paused; 7 cap < MIN_ADVANCE.
    ///      releaseBlocker: 1 unknown job; 2 not Funded or InProgress; 3 deadline passed;
    ///      4 already released; 6 paused; 8 no open ask (none made, or the last one was
    ///      declined or withdrawn); 9 maxRelease < minRelease (the cap fell below this ask's
    ///      smallest release).
    ///      For codes 1 and 2 only asks, openAsk and released are set. minRelease and
    ///      maxRelease are set only when releaseBlocker is 0.
    function releasable(bytes32 jobId) external view returns (AdvanceQuote memory q) {
        Job storage j = jobs[jobId];
        Advance storage a = advances[jobId];
        q.asks = a.asks;
        q.openAsk = a.openAsk;
        q.released = a.released;
        if (j.customer == address(0)) {
            (q.askBlocker, q.releaseBlocker) = (1, 1);
            return q;
        }
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) {
            (q.askBlocker, q.releaseBlocker) = (2, 2);
            return q;
        }
        (q.cap, q.rateBps) = _advanceCap(j);
        q.byRate = (j.customerPayment * uint256(q.rateBps)) / 10_000;
        q.headroom = idHeadroom(j.operatorId);
        q.budget = j.maxOperatingBudget;
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) {
            (q.askBlocker, q.releaseBlocker) = (3, 3);
            return q;
        }
        if (q.released != 0) {
            (q.askBlocker, q.releaseBlocker) = (4, 4);
            return q;
        }

        if (q.asks >= MAX_ASKS) q.askBlocker = 5;
        else if (paused) q.askBlocker = 6;
        else if (q.cap < MIN_ADVANCE) q.askBlocker = 7;

        if (paused) {
            q.releaseBlocker = 6;
        } else if (q.openAsk == 0) {
            q.releaseBlocker = 8;
        } else {
            uint256 maxRelease = q.openAsk < q.cap ? q.openAsk : q.cap;
            uint256 minRelease = _minRelease(q.openAsk);
            if (maxRelease < minRelease) {
                q.releaseBlocker = 9;
            } else {
                q.minRelease = minRelease;
                q.maxRelease = maxRelease;
            }
        }
    }

    /// @dev The smallest release of an ask: max(MIN_ADVANCE, ceil(ask x MIN_RELEASE_BPS / 10000)).
    function _minRelease(uint256 ask) private pure returns (uint256 m) {
        m = (ask * uint256(MIN_RELEASE_BPS) + 9_999) / 10_000;
        if (m < MIN_ADVANCE) m = MIN_ADVANCE;
    }

    /// @dev min(price x the record's rate, the Agent ID's remaining limit, the job's budget),
    ///      using the job's snapshotted operator ID.
    function _advanceCap(Job storage j) private view returns (uint256 cap, uint16 rate) {
        uint256 op = j.operatorId;
        rate = advanceRate(op);
        cap = (j.customerPayment * uint256(rate)) / 10_000;
        uint256 h = idHeadroom(op);
        if (h < cap) cap = h;
        if (j.maxOperatingBudget < cap) cap = j.maxOperatingBudget;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Lifecycle
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Funded -> InProgress. Asking and releasing stay open until delivery or the
    ///         deadline. On a claimed posted job this also ends the customer's idle-claim
    ///         refund (see refund).
    /// @dev No deadline check here, but delivery closes at the deadline (submitDelivery): after
    ///      it, an undelivered job can only be refunded.
    function startWork(bytes32 jobId) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (j.status != JobStatus.Funded) revert InvalidStatus();

        j.status = JobStatus.InProgress;
        emit WorkStarted(jobId);
    }

    /// @notice Record a spend against the job's operating budget. Accounting only: moves no
    ///         tokens. Each receipt hash can be used once, across all jobs.
    function recordExpense(bytes32 jobId, uint256 amount, bytes32 receiptHash) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (j.status != JobStatus.InProgress) revert InvalidStatus();
        if (amount == 0) revert ZeroAmount();
        if (receiptHash == bytes32(0)) revert ZeroHash();
        if (usedReceiptHashes[receiptHash]) revert ReceiptAlreadyUsed();

        uint256 spent = j.onchainExpenses + amount;
        if (spent > j.maxOperatingBudget) revert OverBudget();

        usedReceiptHashes[receiptHash] = true;
        j.onchainExpenses = spent;
        emit ExpenseRecorded(jobId, amount, receiptHash);
    }

    /// @notice Attach the deliverable's hash. InProgress -> Delivered; opens the review window.
    ///         Delivery ends the asking window: an open ask lapses. Delivery closes at the
    ///         deadline, so a late delivery cannot race the customer's timeout refund.
    function submitDelivery(bytes32 jobId, bytes32 deliveryHash) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (j.status != JobStatus.InProgress) revert InvalidStatus();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        if (deliveryHash == bytes32(0)) revert ZeroHash();

        j.deliveryHash = deliveryHash;
        j.status = JobStatus.Delivered;
        deliveredAt[jobId] = uint64(block.timestamp);
        emit DeliverySubmitted(jobId, deliveryHash);
    }

    /// @notice The customer accepts: the operator receives the price minus any early release.
    ///         This is the only settlement that can credit the operator's Agent ID.
    function acceptDelivery(bytes32 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer) revert NotAuthorized();
        if (j.status != JobStatus.Delivered) revert InvalidStatus();
        _settle(jobId, j, true);
    }

    /// @notice The operator settles a delivery the customer left silent for REVIEW_PERIOD.
    function finalizeDelivery(bytes32 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (j.status != JobStatus.Delivered) revert InvalidStatus();
        if (disputed[jobId]) revert AlreadyDisputed();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < uint256(deliveredAt[jobId]) + REVIEW_PERIOD) revert ReviewPeriodOpen();
        _settle(jobId, j, false);
    }

    /// @notice The customer rejects a delivery within REVIEW_PERIOD.
    function dispute(bytes32 jobId) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer) revert NotAuthorized();
        if (j.status != JobStatus.Delivered) revert InvalidStatus();
        if (disputed[jobId]) revert AlreadyDisputed();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= uint256(deliveredAt[jobId]) + REVIEW_PERIOD) revert ReviewPeriodOver();
        disputed[jobId] = true;
        emit DeliveryDisputed(jobId);
    }

    /// @notice The admin rules on a disputed delivery: refund what is still in escrow to the
    ///         customer (any release is written off), or settle it to the operator with no
    ///         credit. Cannot change amounts or payees. The admin cannot rule on a job where it
    ///         is the customer or the operator.
    function resolveDispute(bytes32 jobId, bool refundCustomer) external nonReentrant onlyAdmin {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender == j.customer || msg.sender == j.operator) revert NotAuthorized();
        if (j.status != JobStatus.Delivered || !disputed[jobId]) revert NotDisputed();
        emit DisputeResolved(jobId, refundCustomer);
        if (refundCustomer) {
            _refund(jobId, j);
        } else {
            _settle(jobId, j, false);
        }
    }

    /// @dev Pays the operator the price minus the early release, and records the credit. The
    ///      settlement is credited only when the customer accepted explicitly, the release was
    ///      at least MIN_CREDIT_PRINCIPAL, the pair has no credit yet and the customer has
    ///      granted fewer than MAX_CREDITS_GRANTED. RateChanged, when emitted, is the log right
    ///      after CreditRepaymentRecorded. Never reads the registry.
    function _settle(bytes32 jobId, Job storage j, bool explicitCustomerAcceptance) private {
        uint256 op = j.operatorId;
        uint256 released = advances[jobId].released;
        uint256 operatorNet = j.customerPayment - released; // > 0: a release is at most 85% of the price

        j.status = JobStatus.Accepted;
        terminalAt[jobId] = uint64(block.timestamp);
        totalEscrowed -= operatorNet;
        settledJobs[op] += 1;
        if (posted[jobId]) activeClaims[op] -= 1;

        if (released > 0) {
            uint256 cust = j.customerId;
            idOutstanding[op] -= released;
            totalOutstanding -= released;
            repaidJobs[op] += 1;
            bool credited = explicitCustomerAcceptance && released >= MIN_CREDIT_PRINCIPAL
                && pairCredited[op][cust] < PAIR_CREDIT_CAP && creditsGranted[cust] < MAX_CREDITS_GRANTED;
            if (credited) {
                pairCredited[op][cust] += 1;
                acceptedJobs[op] += 1;
                creditsGranted[cust] += 1;
            }
            emit AdvanceSettled(jobId, op, released);
            emit CreditRepaymentRecorded(jobId, op, cust, credited);
            if (credited) emit RateChanged(op, advanceRate(op));
        }

        emit JobSettled(jobId, released, operatorNet);
        emit SettlementRecorded(jobId, explicitCustomerAcceptance);

        asset.safeTransfer(j.operator, operatorNet);
    }

    /// @notice Send what is still in escrow back to the customer and write off any early
    ///         release against the operator's Agent ID.
    /// @dev The operator may refund any live job. The customer or the admin may refund after
    ///      the deadline, only if the work was never delivered. The customer may also refund an
    ///      idle claim: a claimed posted job still Funded (startWork not called) with nothing
    ///      released, once CLAIM_START_GRACE has passed since the claim; with nothing released
    ///      there is no write-off. An exit: works while paused and never reads the registry.
    function refund(bytes32 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();

        bool byOperator = msg.sender == j.operator;
        // forge-lint: disable-next-line(block-timestamp)
        bool timedOut = (msg.sender == j.customer || msg.sender == admin) && block.timestamp >= j.deadline;
        // forge-lint: disable-next-line(block-timestamp)
        bool graceOver = block.timestamp >= uint256(claimedAt[jobId]) + CLAIM_START_GRACE;
        bool idleClaim = msg.sender == j.customer && posted[jobId] && j.status == JobStatus.Funded
            && advances[jobId].released == 0 && graceOver;
        if (!byOperator && !timedOut && !idleClaim) revert NotAuthorized();

        if (
            j.status != JobStatus.Funded && j.status != JobStatus.InProgress
                && j.status != JobStatus.Delivered
        ) revert InvalidStatus();
        if (!byOperator && j.status == JobStatus.Delivered) revert InvalidStatus();

        _refund(jobId, j);
    }

    /// @dev The customer gets the price minus the early release. A release of any size is
    ///      written off on both records, counts in writtenOffJobs and comes off the operator's
    ///      headroom for good. Only a release of at least MIN_CREDIT_PRINCIPAL also counts in
    ///      penaltyJobs, which cuts the operator's rate. Never reads the registry.
    function _refund(bytes32 jobId, Job storage j) private {
        uint256 op = j.operatorId;
        uint256 released = advances[jobId].released;
        uint256 restitution = j.customerPayment - released; // > 0: a release is at most 85% of the price

        j.status = JobStatus.Refunded;
        terminalAt[jobId] = uint64(block.timestamp);
        totalEscrowed -= restitution;
        if (posted[jobId]) activeClaims[op] -= 1;
        emit JobRefunded(jobId, restitution);

        if (released > 0) {
            uint256 cust = j.customerId;
            bool penalty = released >= MIN_CREDIT_PRINCIPAL;
            idOutstanding[op] -= released;
            totalOutstanding -= released;
            totalWrittenOff += released;
            writtenOffPrincipal[op] += released;
            writtenOffJobs[op] += 1;
            if (penalty) penaltyJobs[op] += 1;
            customerSideWriteOffJobs[cust] += 1;
            customerSideWriteOffPrincipal[cust] += released;
            emit AdvanceWrittenOff(jobId, op, cust, released, penalty);
            emit CustomerSideWriteOffRecorded(jobId, cust, released);
            if (penalty) emit RateChanged(op, advanceRate(op));
        }

        asset.safeTransfer(j.customer, restitution);
    }

    /// @notice Cancel a job that was never funded. The customer, the operator or the admin may
    ///         cancel it; no money moves.
    function cancel(bytes32 jobId) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer && msg.sender != j.operator && msg.sender != admin) {
            revert NotAuthorized();
        }
        if (j.status != JobStatus.Created) revert InvalidStatus();

        j.status = JobStatus.Cancelled;
        terminalAt[jobId] = uint64(block.timestamp);
        emit JobCancelled(jobId);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Credit: pure functions of the Agent ID's on-chain history
    // ─────────────────────────────────────────────────────────────────────

    /// @notice max(3000, min(8500, 5000 + 500·credited) − 1500·penalties), saturating. Growth is
    ///         capped before penalties are subtracted, so a penalty always lowers a rate that is
    ///         above the floor. penalties counts only write-offs of at least 1 USDT
    ///         (penaltyJobs).
    function advanceRate(uint256 agentId) public view returns (uint16) {
        uint256 grown = uint256(BASE_BPS) + uint256(GROWTH_BPS) * uint256(acceptedJobs[agentId]);
        if (grown > CAP_BPS) grown = CAP_BPS;
        uint256 penalty = uint256(PENALTY_BPS) * uint256(penaltyJobs[agentId]);
        uint256 r = penalty >= grown ? 0 : grown - penalty;
        if (r < FLOOR_BPS) r = FLOOR_BPS;
        return SafeCast.toUint16(r);
    }

    /// @notice min(10, 1.8 + 0.5·credited) USDT. Never falls.
    function idLimit(uint256 agentId) public view returns (uint256) {
        uint256 limit = STARTER_LIMIT + LIMIT_STEP * uint256(acceptedJobs[agentId]);
        return limit > MAX_ID_LIMIT ? MAX_ID_LIMIT : limit;
    }

    /// @notice What the ID can still have released to it: limit − outstanding releases −
    ///         lifetime written-off releases, floored at 0. Losses never refill.
    function idHeadroom(uint256 agentId) public view returns (uint256) {
        uint256 used = idOutstanding[agentId] + writtenOffPrincipal[agentId];
        uint256 limit = idLimit(agentId);
        return used >= limit ? 0 : limit - used;
    }

    /// @notice All of the account's credit fields in one call, looked up through its current
    ///         Agent ID. All zeros when it holds none or the registry cannot answer.
    function creditOf(address account) external view returns (Credit memory c) {
        uint256 id = agentIdOf(account);
        if (id == 0) return c;
        c.agentId = id;
        c.rateBps = advanceRate(id);
        c.grossLimit = idLimit(id);
        c.headroom = idHeadroom(id);
        c.creditedRepayments = acceptedJobs[id];
        c.writeOffs = writtenOffJobs[id];
        c.outstanding = idOutstanding[id];
        c.lostPrincipal = writtenOffPrincipal[id];
    }

    // ─────────────────────────────────────────────────────────────────────
    // Views
    // ─────────────────────────────────────────────────────────────────────

    function deriveJobId(address operator, bytes32 jobSalt) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), operator, jobSalt));
    }

    function derivePostedJobId(address customer, bytes32 jobSalt) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), customer, jobSalt, POSTED_TAG));
    }

    function getJob(bytes32 jobId) external view returns (Job memory) {
        return jobs[jobId];
    }

    function jobStatus(bytes32 jobId) external view returns (JobStatus) {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        return j.status;
    }

    function jobEconomics(bytes32 jobId) external view returns (address, uint256, uint256) {
        Job storage j = jobs[jobId];
        return (j.operator, j.customerPayment, j.maxOperatingBudget);
    }

    function jobParties(bytes32 jobId)
        external
        view
        returns (address customer, address operator, uint256 customerId, uint256 operatorId)
    {
        Job storage j = jobs[jobId];
        return (j.customer, j.operator, j.customerId, j.operatorId);
    }

    function jobDeadline(bytes32 jobId) external view returns (uint64) {
        return jobs[jobId].deadline;
    }
}
