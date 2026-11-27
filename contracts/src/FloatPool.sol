// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {AgentIdGate} from "./AgentIdGate.sol";
import {IJobVaultView, IERC20Decimals} from "./interfaces.sol";

/// @title FloatPool — team-funded advances against escrowed jobs, with credit kept per Agent ID
/// @notice An operator holding an Agent ID can draw an advance against a funded job whose
///         customer the admin has approved. The advance rate and limit are pure functions of
///         that Agent ID's on-chain history, so a write-off follows the person, not the wallet.
/// @dev Fee: 2% of principal, 20% of it to a first-loss reserve. A write-off is absorbed by the
///      reserve first, then by pool capital. Raising a cap waits 2 days; lowering is immediate.
///      The pause blocks only deposits and advances. Repay and writeOff are callable only by
///      the JobVault. There is no operator allowlist: holding an Agent ID is the gate.
contract FloatPool is AgentIdGate, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum AdvanceStatus { None, Issued, Repaid, WrittenOff }

    struct Advance {
        bytes32 jobId;
        address operatorOrg;
        uint256 principal;
        uint256 fee;
        uint64 openedAt;
        AdvanceStatus status;
        uint256 operatorId;
        uint256 customerId;
    }

    /// Everything creditOf returns, for one Agent ID.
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

    // ── Rate curve ──
    uint16 public constant BASE_BPS = 5000;     // 50%
    uint16 public constant GROWTH_BPS = 500;    // +5 points per credited repayment
    uint16 public constant PENALTY_BPS = 1500;  // -15 points per write-off
    uint16 public constant FLOOR_BPS = 3000;    // 30%
    uint16 public constant CAP_BPS = 8500;      // 85%
    uint16 public constant FEE_BPS = 200;       // 2% of principal
    uint16 public constant RESERVE_CUT_BPS = 2000;      // 20% of the fee to the first-loss reserve
    uint16 public constant ID_EXPOSURE_CAP_BPS = 1000;  // one Agent ID <= 10% of pool assets
    uint16 public constant UTILIZATION_CAP_BPS = 8000;  // all advances <= 80% of pool assets

    // ── Per-ID limit (18-decimal USDT) ──
    uint256 public constant STARTER_LIMIT = 1.8e18;  // kept below the ~1.9 USDT Agent ID rental price
    uint256 public constant LIMIT_STEP = 0.5e18;
    uint256 public constant MAX_ID_LIMIT = 10e18;
    uint256 public constant MIN_ADVANCE = 0.1e18;
    uint256 public constant MIN_CREDIT_PRINCIPAL = 1e18;  // smaller advances earn no credit
    uint32 public constant PAIR_CREDIT_CAP = 1;           // credits per operator-customer pair, lifetime

    // ── Bytecode ceilings on the admin caps ──
    uint256 public constant HARD_MAX_TOTAL_EXPOSURE = 100e18;
    uint256 public constant HARD_MAX_ADVANCE = 10e18;

    uint256 public constant CAP_RAISE_DELAY = 2 days;
    uint256 public constant ADMIN_TRANSFER_DELAY = 2 days;

    IERC20 public immutable asset;
    IJobVaultView public jobVault;  // set once
    address public admin;
    address public pendingAdmin;
    uint64 public adminTransferAcceptableAt;

    bool public paused;               // blocks deposits and advances only
    uint256 public maxTotalExposure;  // ceiling on totalOutstanding + totalWrittenOff; 0 = never set
    uint256 public maxAdvance;        // ceiling on one advance; 0 = never set
    uint256 public pendingMaxTotalExposure;
    uint256 public pendingMaxAdvance;
    uint64 public capRaiseExecutableAt;
    mapping(address => bool) public allowedDepositor;  // the deposit allowlist is always on

    // ── Pool books ──
    mapping(bytes32 => Advance) public advances;
    uint256 public totalAssets;       // pool-owned capital: idle cash + totalOutstanding; excludes reserve
    uint256 public totalOutstanding;  // open principal
    uint256 public totalWrittenOff;   // lifetime principal lost; counts against maxTotalExposure forever
    uint256 public reserve;           // first-loss buffer from the fee cut
    mapping(address => uint256) public sharesOf;
    uint256 public totalShares;

    // ── Credit, keyed by Agent ID ──
    mapping(uint256 => uint32) public acceptedJobs;     // credited repayments only
    mapping(uint256 => uint32) public repaidJobs;       // every repayment
    mapping(uint256 => uint32) public writtenOffJobs;
    mapping(uint256 => uint256) public writtenOffPrincipal;
    mapping(uint256 => uint256) public idOutstanding;
    mapping(uint256 => mapping(uint256 => uint32)) public pairCredited;  // operatorId => customerId => credits
    mapping(uint256 => uint32) public customerSideWriteOffJobs;
    mapping(uint256 => uint256) public customerSideWriteOffPrincipal;
    mapping(uint256 => bool) public advanceEligibleCustomer;

    // ── Events ──
    event Deposited(address indexed lp, uint256 assets, uint256 shares);
    event Withdrawn(address indexed lp, uint256 assets, uint256 shares);
    event AdvanceIssued(bytes32 indexed jobId, address indexed operator, uint256 indexed operatorId, uint256 principal, uint256 fee, uint16 rateBps);
    event AdvanceRepaid(bytes32 indexed jobId, uint256 principal, uint256 fee, uint256 toReserve);
    event AdvanceWrittenOff(bytes32 indexed jobId, uint256 bondSlashed, uint256 reserveUsed, uint256 socialized);
    event CreditRepaymentRecorded(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, bool credited);
    event CustomerSideWriteOffRecorded(bytes32 indexed jobId, uint256 indexed customerId, uint256 principal);
    event RateChanged(uint256 indexed agentId, uint16 newRateBps);
    event Wired(address indexed jobVault);
    event BondSlashed(bytes32 indexed jobId, uint256 amount);
    event ReserveDrawn(bytes32 indexed jobId, uint256 amount);
    event LossSocialized(bytes32 indexed jobId, uint256 amount);
    event PauseSet(bool paused);
    event CapsSet(uint256 maxTotalExposure, uint256 maxAdvance);
    event CapsRaiseQueued(uint256 maxTotalExposure, uint256 maxAdvance, uint64 executableAt);
    event CapsRaiseCancelled();
    event DepositorAllowed(address indexed depositor, bool allowed);
    event AdvanceEligibleCustomerSet(uint256 indexed customerId, address indexed account, bool eligible);
    event AdminTransferStarted(address indexed currentAdmin, address indexed pendingAdmin, uint64 acceptableAt);
    event AdminTransferCancelled();
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    // ── Errors ──
    error NotJobVault();
    error JobNotFunded();
    error DuplicateAdvance();
    error CapExceeded();
    error NotTreasury();
    error NotAuthorized();
    error ZeroAddress();
    error AlreadyWired();
    error NotWired();
    error NoOpenAdvance();
    error WrongRepayment();
    error ZeroAmount();
    error InsufficientLiquidity();
    error EnforcedPause();
    error CapNotSet();
    error ExposureCapExceeded();
    error DepositorNotAllowed();
    error NoCapRaiseQueued();
    error CapRaiseTimelocked();
    error NotPendingAdmin();
    error AdminTransferTimelocked();
    error MixedCapChange();
    error PoolWipedOut();
    // ── Errors: identity and limits ──
    error CustomerNotAdvanceEligible();
    error IdentityMismatch(address account);
    error SameAgentId();
    error JobDeadlinePassed();
    error AdvanceTooSmall();
    error AdvanceExceedsEscrow();
    error AboveHardCap();
    error ConfigurationMismatch();
    error InvalidAssetDecimals();

    constructor(address asset_, address registry_, address admin_) AgentIdGate(registry_) {
        if (asset_ == address(0) || admin_ == address(0)) revert ZeroAddress();
        if (IERC20Decimals(asset_).decimals() != 18) revert InvalidAssetDecimals();
        asset = IERC20(asset_);
        admin = admin_;
        paused = true;
        allowedDepositor[admin_] = true;
        emit DepositorAllowed(admin_, true);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAuthorized();
        _;
    }

    modifier onlyJobVault() {
        if (address(jobVault) == address(0)) revert NotWired();
        if (msg.sender != address(jobVault)) revert NotJobVault();
        _;
    }

    // ─────────────────────────────────────────────────────────────────────
    // Admin
    // ─────────────────────────────────────────────────────────────────────

    /// @notice Emergency stop for deposits and advances. Withdrawals, repayments and write-offs
    ///         stay open.
    function setPaused(bool value) external onlyAdmin {
        paused = value;
        emit PauseSet(value);
    }

    /// @notice Set the absolute exposure ceilings, within the bytecode hard caps.
    /// @dev The first configuration and any lowering apply at once (and cancel a queued raise).
    ///      A raise waits CAP_RAISE_DELAY. Raising one cap while lowering the other reverts.
    function setCaps(uint256 _maxTotalExposure, uint256 _maxAdvance) external onlyAdmin {
        if (_maxTotalExposure == 0 || _maxAdvance == 0) revert ZeroAmount();
        if (_maxTotalExposure > HARD_MAX_TOTAL_EXPOSURE || _maxAdvance > HARD_MAX_ADVANCE) revert AboveHardCap();
        bool configured = maxTotalExposure != 0;
        bool raises = _maxTotalExposure > maxTotalExposure || _maxAdvance > maxAdvance;
        bool lowers = _maxTotalExposure < maxTotalExposure || _maxAdvance < maxAdvance;
        if (configured && raises && lowers) revert MixedCapChange();
        if (configured && raises) {
            uint64 executableAt = uint64(block.timestamp + CAP_RAISE_DELAY);
            pendingMaxTotalExposure = _maxTotalExposure;
            pendingMaxAdvance = _maxAdvance;
            capRaiseExecutableAt = executableAt;
            emit CapsRaiseQueued(_maxTotalExposure, _maxAdvance, executableAt);
            return;
        }
        if (capRaiseExecutableAt != 0) {
            _clearCapRaise();
            emit CapsRaiseCancelled();
        }
        _applyCaps(_maxTotalExposure, _maxAdvance);
    }

    function executeCapsRaise() external onlyAdmin {
        uint64 executableAt = capRaiseExecutableAt;
        if (executableAt == 0) revert NoCapRaiseQueued();
        if (block.timestamp < executableAt) revert CapRaiseTimelocked();
        uint256 e = pendingMaxTotalExposure;
        uint256 a = pendingMaxAdvance;
        _clearCapRaise();
        _applyCaps(e, a);
    }

    function cancelCapsRaise() external onlyAdmin {
        if (capRaiseExecutableAt == 0) revert NoCapRaiseQueued();
        _clearCapRaise();
        emit CapsRaiseCancelled();
    }

    function _applyCaps(uint256 _maxTotalExposure, uint256 _maxAdvance) private {
        maxTotalExposure = _maxTotalExposure;
        maxAdvance = _maxAdvance;
        emit CapsSet(_maxTotalExposure, _maxAdvance);
    }

    function _clearCapRaise() private {
        pendingMaxTotalExposure = 0;
        pendingMaxAdvance = 0;
        capRaiseExecutableAt = 0;
    }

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

    /// @notice Allow or remove a depositor. Removing one never touches shares it already holds.
    function setDepositorAllowed(address depositor, bool allowed) external onlyAdmin {
        if (depositor == address(0)) revert ZeroAddress();
        allowedDepositor[depositor] = allowed;
        emit DepositorAllowed(depositor, allowed);
    }

    /// @notice Let jobs for this customer's Agent ID draw advances. The ID comes from the live
    ///         registry, so a non-holder reverts AgentIdRequired.
    function grantAdvanceEligibleCustomer(address account) external onlyAdmin {
        uint256 id = _requireAgentId(account);
        advanceEligibleCustomer[id] = true;
        emit AdvanceEligibleCustomerSet(id, account, true);
    }

    /// @notice Stop future advances on this customer's jobs. Open advances and every exit are
    ///         unaffected.
    function revokeAdvanceEligibleCustomer(uint256 customerId) external onlyAdmin {
        advanceEligibleCustomer[customerId] = false;
        emit AdvanceEligibleCustomerSet(customerId, address(0), false);
    }

    /// @notice Bind the JobVault, once. It must use the same token and registry.
    function wireJobVault(address vault) external onlyAdmin {
        if (address(jobVault) != address(0)) revert AlreadyWired();
        if (vault == address(0)) revert ZeroAddress();
        (bool okA, bytes memory a) = vault.staticcall(abi.encodeWithSignature("asset()"));
        (bool okR, bytes memory r) = vault.staticcall(abi.encodeWithSignature("registry()"));
        if (
            !okA || !okR || a.length != 32 || r.length != 32 || abi.decode(a, (address)) != address(asset)
                || abi.decode(r, (address)) != address(registry)
        ) revert ConfigurationMismatch();
        jobVault = IJobVaultView(vault);
        emit Wired(vault);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Underwriting: pure functions of the Agent ID's on-chain history
    // ─────────────────────────────────────────────────────────────────────

    /// @notice clamp(5000 + 500·credited − 1500·writeOffs, 3000, 8500), saturating at the floor.
    function advanceRate(uint256 agentId) public view returns (uint16) {
        uint256 base = uint256(BASE_BPS) + uint256(GROWTH_BPS) * uint256(acceptedJobs[agentId]);
        uint256 penalty = uint256(PENALTY_BPS) * uint256(writtenOffJobs[agentId]);
        uint256 r = penalty >= base ? 0 : base - penalty;
        if (r < FLOOR_BPS) r = FLOOR_BPS;
        if (r > CAP_BPS) r = CAP_BPS;
        return SafeCast.toUint16(r);
    }

    /// @notice min(10, 1.8 + 0.5·credited) USDT.
    function idLimit(uint256 agentId) public view returns (uint256) {
        uint256 limit = STARTER_LIMIT + LIMIT_STEP * uint256(acceptedJobs[agentId]);
        return limit > MAX_ID_LIMIT ? MAX_ID_LIMIT : limit;
    }

    /// @notice What the ID can still borrow: limit − outstanding − lifetime losses, floored at 0.
    ///         Losses never refill.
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

    // ─────────────────────────────────────────────────────────────────────
    // Pool capital (team deposits only)
    //
    //   totalAssets         = idle pool cash + totalOutstanding  (excludes reserve)
    //   asset.balanceOf(this) = idle pool cash + reserve
    // ─────────────────────────────────────────────────────────────────────

    function deposit(uint256 assets, address receiver) external nonReentrant returns (uint256 shares) {
        if (paused) revert EnforcedPause();
        if (!allowedDepositor[msg.sender] || !allowedDepositor[receiver]) revert DepositorNotAllowed();
        if (assets == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        if (totalShares != 0 && totalAssets == 0) revert PoolWipedOut();

        shares = totalShares == 0 ? assets : (assets * totalShares) / totalAssets;
        if (shares == 0) revert ZeroAmount();

        totalShares += shares;
        sharesOf[receiver] += shares;
        totalAssets += assets;
        emit Deposited(receiver, assets, shares);

        asset.safeTransferFrom(msg.sender, address(this), assets);
    }

    /// @notice Redeem shares for idle capital. Never paused.
    function withdraw(uint256 assets, address receiver, address owner) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        if (receiver == address(0)) revert ZeroAddress();
        if (owner != msg.sender) revert NotAuthorized();

        uint256 idle = totalAssets - totalOutstanding;
        if (assets > idle) revert InsufficientLiquidity();

        shares = (assets * totalShares + totalAssets - 1) / totalAssets;  // round up against the withdrawer
        if (shares > sharesOf[owner]) revert InsufficientLiquidity();

        totalShares -= shares;
        sharesOf[owner] -= shares;
        totalAssets -= assets;
        emit Withdrawn(owner, assets, shares);

        asset.safeTransfer(receiver, assets);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Advances
    // ─────────────────────────────────────────────────────────────────────

    struct Quote {
        address operator;
        uint256 operatorId;
        uint256 customerId;
        uint256 principal;
        uint256 fee;
        uint16 rateBps;
    }

    /// @notice Draw an advance against a funded job.
    ///         P = min(⌊C·rate/10000⌋, headroom, maxAdvance, budget); fee = ⌊P·2%⌋.
    /// @dev Check order is part of the spec: a caller with no Agent ID gets AgentIdRequired
    ///      before anything else (after the pause).
    function requestAdvance(bytes32 jobId) external nonReentrant returns (uint256) {
        if (paused) revert EnforcedPause();
        uint256 callerId = _requireAgentId(msg.sender);
        Quote memory q = _quote(jobId, true, callerId);

        advances[jobId] = Advance({
            jobId: jobId,
            operatorOrg: q.operator,
            principal: q.principal,
            fee: q.fee,
            openedAt: uint64(block.timestamp),
            status: AdvanceStatus.Issued,
            operatorId: q.operatorId,
            customerId: q.customerId
        });
        idOutstanding[q.operatorId] += q.principal;
        totalOutstanding += q.principal;

        emit AdvanceIssued(jobId, q.operator, q.operatorId, q.principal, q.fee, q.rateBps);

        asset.safeTransfer(q.operator, q.principal);
        return q.principal;
    }

    /// @notice What requestAdvance would pay the job's operator right now. Reverts with the
    ///         same error requestAdvance would, apart from the caller checks.
    function quoteAdvance(bytes32 jobId) external view returns (uint256 principal, uint256 fee, uint16 rateBps) {
        Quote memory q = _quote(jobId, false, 0);
        return (q.principal, q.fee, q.rateBps);
    }

    function _quote(bytes32 jobId, bool checkCaller, uint256 callerId) private view returns (Quote memory q) {
        if (address(jobVault) == address(0)) revert NotWired();
        if (maxTotalExposure == 0 || maxAdvance == 0) revert CapNotSet();
        if (jobVault.jobStatus(jobId) != IJobVaultView.JobStatus.Funded) revert JobNotFunded();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= jobVault.jobDeadline(jobId)) revert JobDeadlinePassed();

        (address customer, address operator, uint256 customerId, uint256 operatorId) = jobVault.jobParties(jobId);
        if (checkCaller && msg.sender != operator) revert NotTreasury();

        uint256 liveOperatorId = checkCaller ? callerId : _requireAgentId(operator);
        if (liveOperatorId != operatorId) revert IdentityMismatch(operator);
        if (_requireAgentId(customer) != customerId) revert IdentityMismatch(customer);
        if (operatorId == customerId) revert SameAgentId();

        if (!advanceEligibleCustomer[customerId]) revert CustomerNotAdvanceEligible();
        if (advances[jobId].status != AdvanceStatus.None) revert DuplicateAdvance();

        (, uint256 customerPayment, uint256 budget) = jobVault.jobEconomics(jobId);
        uint16 rateBps = advanceRate(operatorId);
        uint256 p = (customerPayment * uint256(rateBps)) / 10_000;
        p = _min(p, idHeadroom(operatorId));
        p = _min(p, maxAdvance);
        p = _min(p, budget);
        if (p < MIN_ADVANCE) revert AdvanceTooSmall();
        uint256 fee = (p * uint256(FEE_BPS)) / 10_000;
        if (p + fee > customerPayment) revert AdvanceExceedsEscrow();

        if (p > totalAssets - totalOutstanding) revert InsufficientLiquidity();
        uint256 exposure = totalOutstanding + totalWrittenOff + p;
        if (exposure > maxTotalExposure || exposure > HARD_MAX_TOTAL_EXPOSURE) revert ExposureCapExceeded();
        if ((idOutstanding[operatorId] + p) * 10_000 > uint256(ID_EXPOSURE_CAP_BPS) * totalAssets) revert CapExceeded();
        if ((totalOutstanding + p) * 10_000 > uint256(UTILIZATION_CAP_BPS) * totalAssets) revert CapExceeded();

        q = Quote({
            operator: operator,
            operatorId: operatorId,
            customerId: customerId,
            principal: p,
            fee: fee,
            rateBps: rateBps
        });
    }

    /// @notice Repay an open advance in full, from inside the vault's settlement. Vault only.
    /// @dev Credit is earned only when the customer explicitly accepted, the principal was at
    ///      least MIN_CREDIT_PRINCIPAL, and this operator-customer pair has not been credited
    ///      before. Every repayment is counted in repaidJobs either way.
    function repayAdvance(bytes32 jobId, uint256 amount, bool explicitCustomerAcceptance)
        external
        onlyJobVault
        nonReentrant
    {
        Advance storage a = advances[jobId];
        if (a.status != AdvanceStatus.Issued) revert NoOpenAdvance();

        uint256 principal = a.principal;
        uint256 fee = a.fee;
        if (amount != principal + fee) revert WrongRepayment();
        uint256 op = a.operatorId;
        uint256 cust = a.customerId;
        uint256 toReserve = (fee * uint256(RESERVE_CUT_BPS)) / 10_000;

        a.status = AdvanceStatus.Repaid;
        idOutstanding[op] -= principal;
        totalOutstanding -= principal;
        reserve += toReserve;
        totalAssets += (fee - toReserve);
        repaidJobs[op] += 1;

        emit AdvanceRepaid(jobId, principal, fee, toReserve);

        bool credited = explicitCustomerAcceptance && principal >= MIN_CREDIT_PRINCIPAL
            && pairCredited[op][cust] < PAIR_CREDIT_CAP;
        if (credited) {
            pairCredited[op][cust] += 1;
            acceptedJobs[op] += 1;
        }
        emit CreditRepaymentRecorded(jobId, op, cust, credited);
        if (credited) emit RateChanged(op, advanceRate(op));

        asset.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @notice Absorb a defaulted advance: bond (always 0), then reserve, then pool capital.
    ///         The loss is recorded against both the operator's and the customer's Agent IDs.
    function writeOff(bytes32 jobId) external onlyJobVault nonReentrant {
        Advance storage a = advances[jobId];
        if (a.status != AdvanceStatus.Issued) revert NoOpenAdvance();

        uint256 op = a.operatorId;
        uint256 cust = a.customerId;
        uint256 loss = a.principal;  // the fee was never earned

        a.status = AdvanceStatus.WrittenOff;
        idOutstanding[op] -= loss;
        totalOutstanding -= loss;
        totalWrittenOff += loss;
        writtenOffJobs[op] += 1;
        writtenOffPrincipal[op] += loss;
        customerSideWriteOffJobs[cust] += 1;
        customerSideWriteOffPrincipal[cust] += loss;

        uint256 bondSlashed = 0;
        emit BondSlashed(jobId, bondSlashed);

        uint256 remaining = loss - bondSlashed;
        uint256 reserveUsed = remaining < reserve ? remaining : reserve;
        reserve -= reserveUsed;
        remaining -= reserveUsed;
        emit ReserveDrawn(jobId, reserveUsed);

        totalAssets -= remaining;
        emit LossSocialized(jobId, remaining);

        emit AdvanceWrittenOff(jobId, bondSlashed, reserveUsed, remaining);
        emit CustomerSideWriteOffRecorded(jobId, cust, loss);
        emit RateChanged(op, advanceRate(op));
    }

    function openAdvanceOf(bytes32 jobId) external view returns (uint256 principal, uint256 fee, bool open) {
        Advance storage a = advances[jobId];
        return (a.principal, a.fee, a.status == AdvanceStatus.Issued);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
