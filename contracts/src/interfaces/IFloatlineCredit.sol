// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IFloatlineCredit — read-only credit views of a deployed FloatPool
/// @notice Every function here is an existing public view of FloatPool, with the same name,
///         arguments and return types, so this interface can be pointed at the deployed pool
///         as is. It adds nothing to FloatPool and FloatPool does not inherit it.
/// @dev Amounts are 18-decimal USDT. Rates are basis points (10000 = 100%). Credit is keyed
///      by Agent ID, which is uint256(keccak256(bytes(handle))) and also the registry's token
///      ID. An account with no Agent ID reads as agentId 0 with every field 0.
///      Credit is a pilot signal from a small team-funded pool. It is not collateral and it
///      says nothing certain about future repayment.
interface IFloatlineCredit {
    /// Field order and types match FloatPool.Credit exactly; the ABI depends on it.
    struct Credit {
        uint256 agentId;            // 0 if the account holds no Agent ID
        uint16 rateBps;             // advance rate, 3000..8500
        uint256 grossLimit;         // borrowing limit before usage
        uint256 headroom;           // grossLimit - outstanding - lostPrincipal, floored at 0
        uint32 creditedRepayments;  // repayments that earned credit
        uint32 writeOffs;           // advances written off as this ID's loss
        uint256 outstanding;        // open advance principal
        uint256 lostPrincipal;      // lifetime principal written off
    }

    /// The account's Agent ID, or 0 if it holds none or the registry cannot answer.
    function agentIdOf(address account) external view returns (uint256);

    /// All of the account's credit fields in one call, looked up through its current Agent ID.
    function creditOf(address account) external view returns (Credit memory);

    /// clamp(5000 + 500 * credited - 1500 * writeOffs, 3000, 8500).
    function advanceRate(uint256 agentId) external view returns (uint16);

    /// min(10, 1.8 + 0.5 * credited) USDT.
    function idLimit(uint256 agentId) external view returns (uint256);

    /// idLimit - open principal - lifetime written-off principal, floored at 0.
    function idHeadroom(uint256 agentId) external view returns (uint256);

    /// Repayments that earned credit (customer accepted, principal >= 1 USDT, first per pair).
    function acceptedJobs(uint256 agentId) external view returns (uint32);

    /// Every repayment, credited or not.
    function repaidJobs(uint256 agentId) external view returns (uint32);

    /// Advances written off against this ID as the operator.
    function writtenOffJobs(uint256 agentId) external view returns (uint32);

    /// Lifetime principal written off against this ID as the operator.
    function writtenOffPrincipal(uint256 agentId) external view returns (uint256);

    /// Open advance principal of this ID.
    function idOutstanding(uint256 agentId) external view returns (uint256);

    /// Write-offs on jobs where this ID was the customer.
    function customerSideWriteOffJobs(uint256 agentId) external view returns (uint32);

    /// Principal written off on jobs where this ID was the customer.
    function customerSideWriteOffPrincipal(uint256 agentId) external view returns (uint256);
}
