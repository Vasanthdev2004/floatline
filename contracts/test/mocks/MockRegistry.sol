// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @dev Agent ID registry stand-in. Mirrors the mainnet behaviour checked on 27 Nov 2026: a
///      non-holder gets balance 0 and an empty handle, without reverting. `setBroken` makes
///      every call revert, to prove that exits never depend on the registry.
///
///      By default balanceOf is 1 exactly when the handle is non-empty. `setBalance` sets the
///      balance apart from the handle, so the two can disagree (a soulbound token still held
///      after the handle lapsed, or a stale handle with no token); `clearBalance` goes back to
///      the default. `setGarbage` makes handleOf return bytes that do not decode as a string.
contract MockRegistry {
    mapping(address => string) internal _handle;
    mapping(address => bool) internal _balanceSet;
    mapping(address => uint256) internal _balance;
    bool public broken;
    bool public garbage;

    function setHandle(address account, string calldata handle) external {
        _handle[account] = handle;
    }

    function clear(address account) external {
        delete _handle[account];
    }

    function setBalance(address account, uint256 balance) external {
        _balanceSet[account] = true;
        _balance[account] = balance;
    }

    function clearBalance(address account) external {
        delete _balanceSet[account];
        delete _balance[account];
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function setGarbage(bool value) external {
        garbage = value;
    }

    function balanceOf(address account) external view returns (uint256) {
        require(!broken, "registry down");
        if (_balanceSet[account]) return _balance[account];
        return bytes(_handle[account]).length == 0 ? 0 : 1;
    }

    function handleOf(address account) external view returns (string memory) {
        require(!broken, "registry down");
        if (garbage) {
            // A string offset of 32 and a length far past the returned data: the caller's ABI
            // decoder rejects it.
            assembly {
                mstore(0, 0x20)
                mstore(0x20, 0xffffffffffffffff)
                return(0, 0x40)
            }
        }
        return _handle[account];
    }
}
