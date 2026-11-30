// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IFloatlineCredit — read-only credit views of a deployed JobVault
/// @notice Every function here is an existing public view of JobVault, with the same name,
///         arguments and return types, so this interface can be pointed at the deployed vault
///         as is. It adds nothing to JobVault and JobVault does not inherit it.
/// @dev Amounts are 18-decimal USDT. Rates are basis points (10000 = 100%). Credit is keyed
///      by Agent ID, which is uint256(keccak256(bytes(handle))) and also the registry's token
///      ID. An account with no Agent ID reads as agentId 0 with every field 0.
///      The names keep their original ABI: a "repayment" here is an early release covered by
///      a settled job, and a "write-off" is an early release on a job that was refunded.
///      Credit is a pilot signal from early releases customers chose to make. It is not
///      collateral and it says nothing certain about future repayment.
interface IFloatlineCredit {
    /// Field order and types match JobVault.Credit exactly; the ABI depends on it.
    struct Credit {
        uint256 agentId;            // 0 if the account holds no Agent ID
        uint16 rateBps;             // advance rate, 3000..8500
        uint256 grossLimit;         // limit on released amounts, before usage
        uint256 headroom;           // grossLimit - outstanding - lostPrincipal, floored at 0
        uint32 creditedRepayments;  // credited settlements (see acceptedJobs)
        uint32 writeOffs;           // write-offs, any size, against this ID as the operator
        uint256 outstanding;        // released early on this ID's jobs that have not ended
        uint256 lostPrincipal;      // lifetime released amounts written off, any size
    }

    /// The account's Agent ID, or 0 if it holds none or the registry cannot answer.
    function agentIdOf(address account) external view returns (uint256);

    /// All of the account's credit fields in one call, looked up through its current Agent ID.
    function creditOf(address account) external view returns (Credit memory);

    /// max(3000, min(8500, 5000 + 500 * credited) - 1500 * penalties), saturating. A penalty is
    /// a write-off of at least 1 USDT (JobVault.penaltyJobs); smaller write-offs do not move it.
    function advanceRate(uint256 agentId) external view returns (uint16);

    /// min(10, 1.8 + 0.5 * credited) USDT.
    function idLimit(uint256 agentId) external view returns (uint256);

    /// idLimit - outstanding releases - lifetime written-off releases, floored at 0.
    function idHeadroom(uint256 agentId) external view returns (uint256);

    /// Credited settlements: the customer accepted, the release was at least 1 USDT, once per
    /// operator-customer pair, and at most 3 per customer ID.
    function acceptedJobs(uint256 agentId) external view returns (uint32);

    /// Every settlement of a job with an early release, credited or not.
    function repaidJobs(uint256 agentId) external view returns (uint32);

    /// Write-offs, any size, against this ID as the operator.
    function writtenOffJobs(uint256 agentId) external view returns (uint32);

    /// Lifetime released amounts written off against this ID as the operator, any size.
    function writtenOffPrincipal(uint256 agentId) external view returns (uint256);

    /// Amounts released early to this ID on jobs that have not ended.
    function idOutstanding(uint256 agentId) external view returns (uint256);

    /// Write-offs, any size, on jobs where this ID was the customer.
    function customerSideWriteOffJobs(uint256 agentId) external view returns (uint32);

    /// Released amounts written off on jobs where this ID was the customer.
    function customerSideWriteOffPrincipal(uint256 agentId) external view returns (uint256);
}
