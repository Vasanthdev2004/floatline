// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {AgentIdGate} from "./AgentIdGate.sol";
import {IERC20Decimals} from "./interfaces.sol";

/// @title JobVault — customer escrow and the settlement waterfall, gated by Agent ID
/// @notice Holds a customer's payment per job. On acceptance, in one transaction, the pool is
///         repaid first (principal + fee) and the operator receives the rest.
/// @dev Both parties must hold distinct Agent IDs, and their IDs are snapshotted on the job.
///      Job IDs are derived, expense receipts are single-use, and only the operator named on a
///      job can create it. A job starts one of two ways: the operator creates it for a named
///      customer, who then funds it; or the customer posts it already funded and any other
///      Agent ID holder claims it. A delivery opens a review window in which the customer
///      accepts or disputes. The pause blocks only new jobs, funding and claims: every exit
///      stays open.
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

    // ── Bytecode limits (18-decimal USDT) ──
    uint256 public constant MIN_JOB_PAYMENT = 2e18;   // 2.00 USDT
    uint256 public constant MAX_JOB_PAYMENT = 20e18;  // 20.00 USDT, hard ceiling on maxJobPayment
    uint256 public constant MIN_DEADLINE_DELAY = 1 hours;
    uint256 public constant MAX_DEADLINE_DELAY = 7 days;
    uint256 public constant REVIEW_PERIOD = 3 days;
    uint256 public constant ADMIN_TRANSFER_DELAY = 2 days;
    uint256 public constant MAX_ACTIVE_CLAIMS = 1;  // claimed, unfinished posted jobs per Agent ID
    // The fifth word of a posted job's ID preimage, so it can never equal a created job's ID.
    bytes32 private constant POSTED_TAG = keccak256("floatline.posted-job");

    // ── Early release (advance) negotiation and Agent ID credit ──
    enum AdvanceStatus { None, Asked, Countered, Rejected, Released, Settled, WrittenOff }

    struct Advance {
        uint256 amount;     // the ask, the counter, or the released amount, by status
        bytes32 noteHash;   // keccak256 of the latest note file; 0 = none
        uint64 updatedAt;
        uint8 asks;         // asks made on this job, at most MAX_ASKS
        AdvanceStatus status;
    }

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

    uint16 public constant BASE_BPS = 5000;
    uint16 public constant GROWTH_BPS = 500;
    uint16 public constant PENALTY_BPS = 1500;
    uint16 public constant FLOOR_BPS = 3000;
    uint16 public constant CAP_BPS = 8500;
    uint256 public constant STARTER_LIMIT = 1.8e18;
    uint256 public constant LIMIT_STEP = 0.5e18;
    uint256 public constant MAX_ID_LIMIT = 10e18;
    uint256 public constant MIN_ADVANCE = 0.1e18;
    uint256 public constant MIN_CREDIT_PRINCIPAL = 1e18;
    uint32 public constant PAIR_CREDIT_CAP = 1;
    uint8 public constant MAX_ASKS = 3;

    IERC20 public immutable asset;
    address public admin;
    address public pendingAdmin;
    uint64 public adminTransferAcceptableAt; // 0 = no transfer pending

    bool public paused;            // blocks createJob and fund only; never an exit
    uint256 public maxJobPayment;  // 0 = never set
    uint256 public totalEscrowed;  // sum of customerPayment over live (funded, unsettled) jobs

    mapping(bytes32 => Job) public jobs;
    mapping(bytes32 => uint64) public deliveredAt;    // 0 = not delivered
    mapping(bytes32 => bool) public disputed;
    mapping(bytes32 => uint64) public terminalAt;     // settle or refund time; 0 = live
    mapping(bytes32 => bool) public usedReceiptHashes;
    mapping(uint256 => uint256) public settledJobs;   // operator Agent ID -> settled job count
    mapping(bytes32 => bool) public posted;           // posted by the customer for anyone to claim
    mapping(uint256 => uint256) public activeClaims;  // operator Agent ID -> claimed posted jobs still live

    mapping(bytes32 => Advance) public advances;
    uint256 public totalOutstanding;   // released, not yet settled or written off
    uint256 public totalWrittenOff;    // lifetime released amounts written off
    mapping(uint256 => uint32) public acceptedJobs;
    mapping(uint256 => uint32) public repaidJobs;
    mapping(uint256 => uint32) public writtenOffJobs;
    mapping(uint256 => uint256) public writtenOffPrincipal;
    mapping(uint256 => uint256) public idOutstanding;
    mapping(uint256 => mapping(uint256 => uint32)) public pairCredited;
    mapping(uint256 => uint32) public customerSideWriteOffJobs;
    mapping(uint256 => uint256) public customerSideWriteOffPrincipal;

    // ── Events ──
    event JobCreated(bytes32 indexed jobId, address indexed customer, address indexed operator, uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline);
    event JobPosted(bytes32 indexed jobId, address indexed customer, uint256 indexed customerId, uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline);
    event JobClaimed(bytes32 indexed jobId, address indexed operator, uint256 indexed operatorId);
    event JobIdentityBound(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId);
    event JobFunded(bytes32 indexed jobId, uint256 amount);
    event WorkStarted(bytes32 indexed jobId);
    event ExpenseRecorded(bytes32 indexed jobId, uint256 amount, bytes32 receiptHash);
    event DeliverySubmitted(bytes32 indexed jobId, bytes32 deliveryHash);
    event JobSettled(bytes32 indexed jobId, uint256 advanceReleased, uint256 operatorNet);
    event AdvanceRequested(bytes32 indexed jobId, uint256 indexed operatorId, uint256 amount, uint256 cap, uint16 rateBps, uint8 askNumber, bytes32 noteHash);
    event AdvanceCountered(bytes32 indexed jobId, uint256 indexed customerId, uint256 asked, uint256 offered, bytes32 noteHash);
    event AdvanceRejected(bytes32 indexed jobId, uint256 indexed customerId, uint256 asked, bytes32 noteHash);
    event AdvanceReleased(bytes32 indexed jobId, address indexed operator, uint256 indexed operatorId, uint256 amount, uint16 rateBps);
    event AdvanceSettled(bytes32 indexed jobId, uint256 indexed operatorId, uint256 amount);
    event AdvanceWrittenOff(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, uint256 amount);
    event CreditRepaymentRecorded(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, bool credited);
    event CustomerSideWriteOffRecorded(bytes32 indexed jobId, uint256 indexed customerId, uint256 principal);
    event RateChanged(uint256 indexed agentId, uint16 newRateBps);
    event SettlementRecorded(bytes32 indexed jobId, bool explicitCustomerAcceptance);
    event JobRefunded(bytes32 indexed jobId, uint256 customerAmount);
    event JobCancelled(bytes32 indexed jobId);
    event DeliveryDisputed(bytes32 indexed jobId);
    event DisputeResolved(bytes32 indexed jobId, bool refunded);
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
    error NoOpenAsk();
    error AskChanged();
    error AskLimit();
    error CounterNotLower();
    error DuplicateAdvance();
    error AdvanceTooSmall();
    error OverAdvanceCap(uint256 cap);

    constructor(address asset_, address registry_, address admin_) AgentIdGate(registry_) {
        if (asset_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (IERC20Decimals(asset_).decimals() != 18) revert InvalidAssetDecimals();
        asset = IERC20(asset_);
        admin = admin_;
        paused = true; // nothing runs until the Safe wires, caps and unpauses
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAuthorized();
        _;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Admin
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Emergency stop for createJob and fund. Every exit stays open.
    /// @dev Unpausing needs the pool wired and the job cap set, so a half-configured vault
    ///      cannot take money.
    function setPaused(bool value) external onlyAdmin {
        if (!value) {
            if (maxJobPayment == 0) revert CapNotSet();
        }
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
    /// @dev The check order is part of the spec: a caller with no Agent ID gets
    ///      AgentIdRequired(caller) before any argument is looked at.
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

    /// @notice The customer escrows the full price. Any allowance at or above it works; exactly
    ///         the price is pulled.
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

        asset.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice The customer posts a job that any other Agent ID holder can claim, and escrows
    ///         the full price now. Exactly the price is pulled.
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

        asset.safeTransferFrom(msg.sender, address(this), customerPayment);
    }

    /// @notice Any Agent ID holder other than the customer takes a posted job. From here it is
    ///         a funded job like any other. The caller passes the terms hash it checked, so it
    ///         can only claim the terms it read. One Agent ID holds at most MAX_ACTIVE_CLAIMS
    ///         claimed jobs that have not ended, so nobody can sit on the whole queue.
    /// @dev A caller with no Agent ID gets AgentIdRequired(caller) before anything else.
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
    // Lifecycle
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Funded -> InProgress. After this no advance can be drawn on the job.
    /// @dev No deadline check: a slightly late operator can still work and deliver until
    ///      someone refunds.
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
    function submitDelivery(bytes32 jobId, bytes32 deliveryHash) external {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (j.status != JobStatus.InProgress) revert InvalidStatus();
        if (deliveryHash == bytes32(0)) revert ZeroHash();

        j.deliveryHash = deliveryHash;
        j.status = JobStatus.Delivered;
        deliveredAt[jobId] = uint64(block.timestamp);
        emit DeliverySubmitted(jobId, deliveryHash);
    }

    /// @notice The customer accepts: pool repaid first, operator paid the rest, one transaction.
    ///         This is the only settlement that can credit the operator.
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

    /// @notice The admin rules on a disputed delivery: full refund, or the normal waterfall.
    ///         Cannot change amounts or payees.
    function resolveDispute(bytes32 jobId, bool refundCustomer) external nonReentrant onlyAdmin {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (j.status != JobStatus.Delivered || !disputed[jobId]) revert NotDisputed();
        emit DisputeResolved(jobId, refundCustomer);
        if (refundCustomer) {
            _refund(jobId, j);
        } else {
            _settle(jobId, j, false);
        }
    }

    function _settle(bytes32 jobId, Job storage j, bool explicitCustomerAcceptance) private {
        address operator = j.operator;
        uint256 op = j.operatorId;
        Advance storage a = advances[jobId];
        uint256 released = a.status == AdvanceStatus.Released ? a.amount : 0;
        uint256 operatorNet = j.customerPayment - released;

        j.status = JobStatus.Accepted;
        terminalAt[jobId] = uint64(block.timestamp);
        totalEscrowed -= operatorNet;
        settledJobs[op] += 1;
        if (posted[jobId]) activeClaims[op] -= 1;

        if (released > 0) {
            uint256 cust = j.customerId;
            a.status = AdvanceStatus.Settled;
            idOutstanding[op] -= released;
            totalOutstanding -= released;
            repaidJobs[op] += 1;
            bool credited = explicitCustomerAcceptance && released >= MIN_CREDIT_PRINCIPAL
                && pairCredited[op][cust] < PAIR_CREDIT_CAP;
            if (credited) {
                pairCredited[op][cust] += 1;
                acceptedJobs[op] += 1;
            }
            emit AdvanceSettled(jobId, op, released);
            emit CreditRepaymentRecorded(jobId, op, cust, credited);
            if (credited) emit RateChanged(op, advanceRate(op));
        }

        emit JobSettled(jobId, released, operatorNet);
        emit SettlementRecorded(jobId, explicitCustomerAcceptance);
        asset.safeTransfer(operator, operatorNet);
    }

    /// @notice Return the full escrow to the customer and write off any open advance.
    /// @dev The operator may refund any live job. The customer or the admin may refund only
    ///      after the deadline and only if the work was never delivered.
    function refund(bytes32 jobId) external nonReentrant {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();

        bool byOperator = msg.sender == j.operator;
        // forge-lint: disable-next-line(block-timestamp)
        bool timedOut = (msg.sender == j.customer || msg.sender == admin) && block.timestamp >= j.deadline;
        if (!byOperator && !timedOut) revert NotAuthorized();

        if (
            j.status != JobStatus.Funded && j.status != JobStatus.InProgress
                && j.status != JobStatus.Delivered
        ) revert InvalidStatus();
        if (!byOperator && j.status == JobStatus.Delivered) revert InvalidStatus();

        _refund(jobId, j);
    }

    function _refund(bytes32 jobId, Job storage j) private {
        address customer = j.customer;
        Advance storage a = advances[jobId];
        uint256 released = a.status == AdvanceStatus.Released ? a.amount : 0;
        uint256 restitution = j.customerPayment - released;

        j.status = JobStatus.Refunded;
        terminalAt[jobId] = uint64(block.timestamp);
        totalEscrowed -= restitution;
        if (posted[jobId]) activeClaims[j.operatorId] -= 1;
        emit JobRefunded(jobId, restitution);

        if (released > 0) {
            uint256 op = j.operatorId;
            uint256 cust = j.customerId;
            a.status = AdvanceStatus.WrittenOff;
            idOutstanding[op] -= released;
            totalOutstanding -= released;
            totalWrittenOff += released;
            writtenOffJobs[op] += 1;
            writtenOffPrincipal[op] += released;
            customerSideWriteOffJobs[cust] += 1;
            customerSideWriteOffPrincipal[cust] += released;
            emit AdvanceWrittenOff(jobId, op, cust, released);
            emit CustomerSideWriteOffRecorded(jobId, cust, released);
            emit RateChanged(op, advanceRate(op));
        }

        asset.safeTransfer(customer, restitution);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Early release: ask, counter, reject, release
    // ─────────────────────────────────────────────────────────────────────

    /// @notice The operator asks the customer to release part of the escrowed price now.
    function requestAdvance(bytes32 jobId, uint256 amount, bytes32 noteHash) external {
        if (paused) revert EnforcedPause();
        uint256 callerId = _requireAgentId(msg.sender);
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.operator) revert NotAuthorized();
        if (callerId != j.operatorId) revert IdentityMismatch(msg.sender);
        if (_requireAgentId(j.customer) != j.customerId) revert IdentityMismatch(j.customer);
        Advance storage a = advances[jobId];
        _checkAskable(j, a);
        (uint256 cap, uint16 rate) = _advanceCap(j);
        if (amount < MIN_ADVANCE) revert AdvanceTooSmall();
        if (amount > cap) revert OverAdvanceCap(cap);

        uint8 n = a.asks + 1;
        a.amount = amount;
        a.noteHash = noteHash;
        a.updatedAt = uint64(block.timestamp);
        a.asks = n;
        a.status = AdvanceStatus.Asked;
        emit AdvanceRequested(jobId, j.operatorId, amount, cap, rate, n, noteHash);
    }

    /// @notice The customer proposes a lower figure. Moves no money.
    function counterAdvance(bytes32 jobId, uint256 amount, bytes32 noteHash) external {
        (Job storage j, Advance storage a) = _openAsk(jobId);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        if (amount < MIN_ADVANCE) revert AdvanceTooSmall();
        uint256 asked = a.amount;
        if (amount >= asked) revert CounterNotLower();
        a.amount = amount;
        a.noteHash = noteHash;
        a.updatedAt = uint64(block.timestamp);
        a.status = AdvanceStatus.Countered;
        emit AdvanceCountered(jobId, j.customerId, asked, amount, noteHash);
    }

    /// @notice The customer declines the open ask. Moves no money.
    function rejectAdvance(bytes32 jobId, bytes32 noteHash) external {
        (Job storage j, Advance storage a) = _openAsk(jobId);
        a.noteHash = noteHash;
        a.updatedAt = uint64(block.timestamp);
        a.status = AdvanceStatus.Rejected;
        emit AdvanceRejected(jobId, j.customerId, a.amount, noteHash);
    }

    /// @notice The customer releases exactly the open ask from this job's escrow to the operator.
    function releaseAdvance(bytes32 jobId, uint256 amount) external nonReentrant {
        if (paused) revert EnforcedPause();
        (Job storage j, Advance storage a) = _openAsk(jobId);
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        if (amount != a.amount) revert AskChanged();
        _checkLiveIdentity(j);
        (uint256 cap, uint16 rate) = _advanceCap(j);
        if (amount > cap) revert OverAdvanceCap(cap);

        uint256 op = j.operatorId;
        a.status = AdvanceStatus.Released;
        a.updatedAt = uint64(block.timestamp);
        idOutstanding[op] += amount;
        totalOutstanding += amount;
        totalEscrowed -= amount;
        emit AdvanceReleased(jobId, j.operator, op, amount, rate);

        asset.safeTransfer(j.operator, amount);
    }

    /// @notice The most the contract would let this job's customer release right now.
    function quoteAdvance(bytes32 jobId) external view returns (uint256 cap, uint16 rateBps) {
        Job storage j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        _checkAskable(j, advances[jobId]);
        _checkLiveIdentity(j);
        (cap, rateBps) = _advanceCap(j);
        if (cap < MIN_ADVANCE) revert AdvanceTooSmall();
    }

    /// @dev The customer answering the open ask on a live job.
    function _openAsk(bytes32 jobId) private view returns (Job storage j, Advance storage a) {
        j = jobs[jobId];
        if (j.customer == address(0)) revert UnknownJob();
        if (msg.sender != j.customer) revert NotAuthorized();
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) revert InvalidStatus();
        a = advances[jobId];
        if (a.status != AdvanceStatus.Asked) revert NoOpenAsk();
    }

    function _checkAskable(Job storage j, Advance storage a) private view {
        if (j.status != JobStatus.Funded && j.status != JobStatus.InProgress) revert InvalidStatus();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= j.deadline) revert JobDeadlinePassed();
        if (a.status >= AdvanceStatus.Released) revert DuplicateAdvance();
        if (a.asks >= MAX_ASKS) revert AskLimit();
    }

    /// @dev min(price x the record's rate, the Agent ID's remaining limit, the job's budget).
    function _advanceCap(Job storage j) private view returns (uint256 cap, uint16 rate) {
        uint256 op = j.operatorId;
        rate = advanceRate(op);
        cap = (j.customerPayment * uint256(rate)) / 10_000;
        uint256 h = idHeadroom(op);
        if (h < cap) cap = h;
        if (j.maxOperatingBudget < cap) cap = j.maxOperatingBudget;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Credit: pure functions of the Agent ID's on-chain history
    // ─────────────────────────────────────────────────────────────────────

    function advanceRate(uint256 agentId) public view returns (uint16) {
        uint256 base = uint256(BASE_BPS) + uint256(GROWTH_BPS) * uint256(acceptedJobs[agentId]);
        uint256 penalty = uint256(PENALTY_BPS) * uint256(writtenOffJobs[agentId]);
        uint256 r = penalty >= base ? 0 : base - penalty;
        if (r < FLOOR_BPS) r = FLOOR_BPS;
        if (r > CAP_BPS) r = CAP_BPS;
        return uint16(r);
    }

    function idLimit(uint256 agentId) public view returns (uint256) {
        uint256 limit = STARTER_LIMIT + LIMIT_STEP * uint256(acceptedJobs[agentId]);
        return limit > MAX_ID_LIMIT ? MAX_ID_LIMIT : limit;
    }

    function idHeadroom(uint256 agentId) public view returns (uint256) {
        uint256 used = idOutstanding[agentId] + writtenOffPrincipal[agentId];
        uint256 limit = idLimit(agentId);
        return used >= limit ? 0 : limit - used;
    }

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

    /// @notice Cancel a job that was never funded.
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
