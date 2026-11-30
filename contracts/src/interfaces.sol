// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice The two views Floatline reads from the Agent ID registry on BSC
///         (0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F, "SPACE ID Agent ID").
/// @dev Checked against mainnet on 27 Nov 2026: a non-holder returns balance 0 and an empty
///      handle (no revert), and a holder's ERC-721 token ID equals keccak256(bytes(handle)) of
///      the raw handle, with no ".ai" suffix.
interface IAgentIdRegistry {
    function balanceOf(address owner) external view returns (uint256);
    function handleOf(address owner) external view returns (string memory);
}

interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

interface IFloatPool {
    function asset() external view returns (address);
    function registry() external view returns (address);
    function repayAdvance(bytes32 jobId, uint256 amount, bool explicitCustomerAcceptance) external;
    function writeOff(bytes32 jobId) external;
    function openAdvanceOf(bytes32 jobId) external view returns (uint256 principal, uint256 fee, bool open);
}

interface IJobVaultView {
    enum JobStatus { Created, Funded, InProgress, Delivered, Accepted, Refunded, Cancelled, Posted }
    function jobStatus(bytes32 jobId) external view returns (JobStatus);
    function jobEconomics(bytes32 jobId)
        external
        view
        returns (address operator, uint256 customerPayment, uint256 maxOperatingBudget);
    function jobParties(bytes32 jobId)
        external
        view
        returns (address customer, address operator, uint256 customerId, uint256 operatorId);
    function jobDeadline(bytes32 jobId) external view returns (uint64);
}
