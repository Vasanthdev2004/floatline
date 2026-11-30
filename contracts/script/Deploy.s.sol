// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JobVault} from "../src/JobVault.sol";

/// @notice Deploys JobVault on BSC mainnet with the Safe as admin.
///
/// The script deploys and nothing else. The vault starts paused with no job cap, and the
/// deployer key has no powers over it: every later step is a Safe transaction, in this order
/// (see the mainnet runbook in the README):
///
///   1. vault.setMaxJobPayment(5e18)
///   2. vault.setPaused(false)
///
/// Nothing can be escrowed before step 2: the vault is paused, and unpausing needs the job cap.
///
/// Usage:
///   export BSC_RPC_URL=...
///   export FLOATLINE_SAFE=0x...          # the Safe; becomes the vault's admin
///   cast wallet import floatline-deployer --interactive
///   forge script script/Deploy.s.sol --rpc-url "$BSC_RPC_URL" \
///     --account floatline-deployer --sender <deployer address> --broadcast --verify
contract Deploy is Script {
    uint256 internal constant BSC_CHAIN_ID = 56;
    address internal constant BSC_USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant AGENT_ID_REGISTRY = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;
    uint256 internal constant LAUNCH_MAX_JOB_PAYMENT = 5e18;

    struct Config {
        address asset;
        address registry;
        address safe;
    }

    function run() external returns (JobVault) {
        require(block.chainid == BSC_CHAIN_ID, "Deploy: not BSC mainnet (chain 56)");
        Config memory cfg = Config({asset: BSC_USDT, registry: AGENT_ID_REGISTRY, safe: vm.envAddress("FLOATLINE_SAFE")});
        return deploy(cfg);
    }

    /// The logic lives here so DeployScript.t.sol exercises exactly what ships.
    function deploy(Config memory cfg) public returns (JobVault vault) {
        require(cfg.safe != address(0), "Deploy: FLOATLINE_SAFE must be set");
        require(cfg.safe.code.length != 0, "Deploy: FLOATLINE_SAFE has no code (is the Safe deployed on this chain?)");

        vm.startBroadcast();
        vault = new JobVault(cfg.asset, cfg.registry, cfg.safe);
        vm.stopBroadcast();

        console2.log("chain          ", block.chainid);
        console2.log("block          ", block.number);
        console2.log("asset (USDT)   ", cfg.asset);
        console2.log("registry       ", cfg.registry);
        console2.log("JobVault       ", address(vault));
        console2.log("admin (Safe)   ", vault.admin());
        console2.log("vault paused   ", vault.paused());
        console2.log("Next, two Safe transactions to the JobVault, in this order:");
        console2.log("  1. setMaxJobPayment(uint256)", LAUNCH_MAX_JOB_PAYMENT);
        console2.log("  2. setPaused(false)");
    }
}
