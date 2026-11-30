// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev 18-decimal USDT stand-in (BSC USDT is 18 decimals).
///
/// Every movement is appended to `transferLog`, so the settlement and refund tests can check
/// who was paid, how much and in what order. `transferFromCalls` counts transferFrom calls, so
/// a test can show that a release spends no allowance.
contract MockUSDT is IERC20 {
    string public constant name = "Mock Tether USD";
    string public constant symbol = "USDT";
    uint8 public constant decimals = 18;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    struct Movement {
        address from;
        address to;
        uint256 amount;
    }

    Movement[] public transferLog;
    uint256 public transferFromCalls;

    function transferCount() external view returns (uint256) {
        return transferLog.length;
    }

    /// Index of the first transfer into `to`, or type(uint256).max if there was none.
    function firstTransferTo(address to) external view returns (uint256) {
        for (uint256 i = 0; i < transferLog.length; i++) {
            if (transferLog[i].to == to) return i;
        }
        return type(uint256).max;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        transferLog.push(Movement(msg.sender, to, amount));
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        transferFromCalls += 1;
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        transferLog.push(Movement(from, to, amount));
        emit Transfer(from, to, amount);
        return true;
    }
}
