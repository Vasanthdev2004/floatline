// Configuration: the same config.json the skill uses is the single source of chain and
// contract addresses. Environment variables only add what is specific to running a server.
// Floatline is one contract, JobVault; a leftover floatPool key in an old config is ignored.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress, isAddress } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
export const BACKEND_ROOT = resolve(here, '..');
const ZERO = '0x0000000000000000000000000000000000000000';

function address(value) {
  if (!value || !isAddress(value) || value.toLowerCase() === ZERO) return null;
  return getAddress(value);
}

export function loadConfig(overrides = {}) {
  const env = process.env;
  const path = overrides.configPath || env.FLOATLINE_CONFIG || resolve(BACKEND_ROOT, '..', 'skills', 'floatline', 'config.json');
  if (!existsSync(path)) throw new Error(`config not found: ${path}`);
  const file = JSON.parse(readFileSync(path, 'utf8'));

  const cfg = {
    configPath: path,
    chainId: Number(file.chainId),
    rpcUrls: env.FLOATLINE_RPC_URL ? env.FLOATLINE_RPC_URL.split(',').map((s) => s.trim()) : file.rpcUrls || [],
    // Nodes used for eth_getLogs only. They must keep log history back to the deployment
    // block; most keyless public nodes keep a few hours. Empty = use rpcUrls.
    logsRpcUrls: env.FLOATLINE_LOGS_RPC_URL ? env.FLOATLINE_LOGS_RPC_URL.split(',').map((s) => s.trim()) : file.logsRpcUrls || [],
    explorer: (file.explorer || '').replace(/\/$/, ''),
    jobVault: address(file.jobVault),
    usdt: address(file.usdt),
    registry: address(file.registry),
    deploymentBlock: BigInt(file.deploymentBlock || 0),
    logChunkSize: BigInt(file.logChunkSize || 5000),
    merchantAddress: address(env.MERCHANT_ADDRESS || file.merchant?.address),

    port: Number(env.PORT || 8787),
    dbPath: env.DB_PATH || resolve(BACKEND_ROOT, 'data', 'floatline.sqlite'),
    catalogPath: env.CATALOG_PATH || resolve(BACKEND_ROOT, 'datasets', 'catalog.json'),
    corsOrigin: env.CORS_ORIGIN || '*',
    // A payment must be this deep before a dataset is released.
    minConfirmations: Number(env.MIN_CONFIRMATIONS ?? 3),
    // Where the indexer stops. 'auto': the chain's finalized block when the node reports one
    // (BSC does) and is not a local dev node; 'finalized': whenever the node reports one;
    // 'confirmations': never. Without a finalized block it stays INDEX_CONFIRMATIONS blocks
    // behind the head. Either way it checks the hash of the last block it indexed on every sync
    // and reads the last blocks again if a reorg replaced it (see indexer.mjs).
    indexFinality: ['auto', 'finalized', 'confirmations'].includes(env.INDEX_FINALITY) ? env.INDEX_FINALITY : 'auto',
    indexConfirmations: BigInt(env.INDEX_CONFIRMATIONS ?? 2),
    syncIntervalMs: Number(env.SYNC_INTERVAL_MS ?? 15_000),
    cacheMs: Number(env.CACHE_MS ?? 30_000),
    // The hackathon submission window. Only calls inside it count toward the 30-holder gate.
    windowStart: Math.floor(Date.parse(env.WINDOW_START || '2026-11-18T08:00:00Z') / 1000),
    windowEnd: Math.floor(Date.parse(env.WINDOW_END || '2026-12-09T08:00:00Z') / 1000),
    gateTarget: Number(env.GATE_TARGET ?? 30),
    // Wallets of team members, comma separated. They are still counted, and flagged as team on
    // the proof page.
    teamAddresses: (env.TEAM_ADDRESSES || '').split(',').map((s) => address(s.trim())).filter(Boolean),
    // Refuse to index a range the node cannot prove it has logs for (see chain.mjs). On by
    // default on BSC mainnet, where USDT is the canary; off on local test chains.
    logCanary: env.LOG_CANARY !== undefined ? env.LOG_CANARY === 'true' : Number(file.chainId) === 56,
    ...overrides,
  };

  if (!cfg.chainId) throw new Error('config: chainId missing');
  if (cfg.rpcUrls.length === 0) throw new Error('config: no RPC URL');
  if (!cfg.usdt) throw new Error('config: usdt address missing');
  if (!cfg.registry) throw new Error('config: registry address missing');
  cfg.contractsDeployed = Boolean(cfg.jobVault);
  return cfg;
}
