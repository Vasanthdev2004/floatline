// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @dev Agent ID registry stand-in. Mirrors the mainnet behaviour checked on 27 Nov 2026: a
///      non-holder gets balance 0 and an empty handle, without reverting. `setBroken` makes
///      every call revert, to prove that exits never depend on the registry.
contract MockRegistry {
    mapping(address => string) internal _handle;
    bool public broken;

    function setHandle(address account, string calldata handle) external {
        _handle[account] = handle;
    }

    function clear(address account) external {
        delete _handle[account];
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function balanceOf(address account) external view returns (uint256) {
        require(!broken, "registry down");
        return bytes(_handle[account]).length == 0 ? 0 : 1;
    }

    function handleOf(address account) external view returns (string memory) {
        require(!broken, "registry down");
        return _handle[account];
    }
}
