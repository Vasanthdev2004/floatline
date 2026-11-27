// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {JobVault} from "../src/JobVault.sol";
import {FloatPool} from "../src/FloatPool.sol";

/// @notice Deploys JobVault and FloatPool on BSC mainnet with the Safe as admin.
///
/// The script deploys and nothing else. Both contracts start paused, unwired and uncapped, and
/// the deployer key has no powers over them: every later step is a Safe transaction, in this
/// order (see the mainnet runbook in the README):
///
///   1. vault.wireFloatPool(pool), pool.wireJobVault(vault)
///   2. pool.setCaps(100e18, 2e18), vault.setMaxJobPayment(5e18)
///   3. pool.grantAdvanceEligibleCustomer(<each pilot customer wallet>)
///   4. pool.setPaused(false)                      (the pool's pause blocks deposits)
///   5. usdt.approve(pool, seed), pool.deposit(seed, safe)
///   6. vault.setPaused(false)
///
/// Nothing can be borrowed between steps 4 and 6: the vault is still paused, so no job can be
/// funded, and an advance needs a funded job.
///
/// Usage:
///   export BSC_RPC_URL=...
///   export FLOATLINE_SAFE=0x...          # the Safe; becomes admin of both contracts
///   cast wallet import floatline-deployer --interactive
///   forge script script/Deploy.s.sol --rpc-url "$BSC_RPC_URL" \
///     --account floatline-deployer --sender <deployer address> --broadcast --verify
contract Deploy is Script {
    uint256 internal constant BSC_CHAIN_ID = 56;
    address internal constant BSC_USDT = 0x55d398326f99059fF775485246999027B3197955;
    address internal constant AGENT_ID_REGISTRY = 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F;

    struct Config {
        address asset;
        address registry;
        address safe;
    }

    function run() external returns (JobVault, FloatPool) {
        require(block.chainid == BSC_CHAIN_ID, "Deploy: not BSC mainnet (chain 56)");
        Config memory cfg = Config({asset: BSC_USDT, registry: AGENT_ID_REGISTRY, safe: vm.envAddress("FLOATLINE_SAFE")});
        return deploy(cfg);
    }

    /// The logic lives here so DeployScript.t.sol exercises exactly what ships.
    function deploy(Config memory cfg) public returns (JobVault vault, FloatPool pool) {
        require(cfg.safe != address(0), "Deploy: FLOATLINE_SAFE must be set");
        require(cfg.safe.code.length != 0, "Deploy: FLOATLINE_SAFE has no code (is the Safe deployed on this chain?)");

        vm.startBroadcast();
        vault = new JobVault(cfg.asset, cfg.registry, cfg.safe);
        pool = new FloatPool(cfg.asset, cfg.registry, cfg.safe);
        vm.stopBroadcast();

        console2.log("chain          ", block.chainid);
        console2.log("block          ", block.number);
        console2.log("asset (USDT)   ", cfg.asset);
        console2.log("registry       ", cfg.registry);
        console2.log("JobVault       ", address(vault));
        console2.log("FloatPool      ", address(pool));
        console2.log("admin (Safe)   ", vault.admin());
        console2.log("vault paused   ", vault.paused());
        console2.log("pool paused    ", pool.paused());
        console2.log("Next: the Safe wires, caps, grants customers, seeds and unpauses.");
    }
}
