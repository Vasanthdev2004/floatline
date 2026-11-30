// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";

/// @title CreditGatedList — EXAMPLE ONLY, not part of Floatline and not deployed
/// @notice Shows how another contract can read Floatline credit from the deployed JobVault,
///         through IFloatlineCredit. An account may join this list only if it holds an Agent
///         ID, has at least `minRepayments` credited settlements, and has never had a write-off
///         of any size against it as an operator.
/// @dev `floatline` is the JobVault address. The policy is "never had a write-off", so the
///      check is lostPrincipal == 0: every written-off amount, however small, counts. The check
///      is made once, at join time. Credit can change later, so a real consumer that cares
///      about the present state should call `eligible` again when it matters.
contract CreditGatedList {
    IFloatlineCredit public immutable floatline;
    uint32 public immutable minRepayments;

    mapping(uint256 agentId => bool) public joined;

    error NoAgentId();
    error NotEnoughRepayments(uint32 have, uint32 need);
    error HasWriteOff(uint256 lostPrincipal);
    error AlreadyJoined();

    event Joined(address indexed account, uint256 indexed agentId);

    constructor(IFloatlineCredit floatline_, uint32 minRepayments_) {
        floatline = floatline_;
        minRepayments = minRepayments_;
    }

    /// Reverts with the reason the account does not qualify; returns its Agent ID if it does.
    function eligible(address account) public view returns (uint256 agentId) {
        IFloatlineCredit.Credit memory c = floatline.creditOf(account);
        if (c.agentId == 0) revert NoAgentId();
        if (c.creditedRepayments < minRepayments) revert NotEnoughRepayments(c.creditedRepayments, minRepayments);
        if (c.lostPrincipal != 0) revert HasWriteOff(c.lostPrincipal);
        return c.agentId;
    }

    /// One entry per Agent ID, so the same Agent ID never joins twice.
    function join() external {
        uint256 agentId = eligible(msg.sender);
        if (joined[agentId]) revert AlreadyJoined();
        joined[agentId] = true;
        emit Joined(msg.sender, agentId);
    }
}
