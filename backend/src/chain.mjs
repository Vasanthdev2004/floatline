// Chain access and small formatting helpers shared by the merchant, the indexer and the API.

import { createPublicClient, http, fallback, formatUnits, keccak256, encodeAbiParameters } from 'viem';

export function createClient(cfg) {
  return createPublicClient({
    transport: fallback(cfg.rpcUrls.map((u) => http(u, { batch: true, timeout: 20_000, retryCount: 2 }))),
  });
}

/// Client used for eth_getLogs. Many public BSC nodes keep event logs for only a few hours,
/// so log queries can be pointed at a node with full history (config: logsRpcUrls).
export function createLogsClient(cfg) {
  const urls = cfg.logsRpcUrls?.length ? cfg.logsRpcUrls : cfg.rpcUrls;
  return createPublicClient({
    transport: fallback(urls.map((u) => http(u, { batch: true, timeout: 30_000, retryCount: 2 }))),
  });
}

/// Does this node really serve logs at this height? A node that has dropped old logs answers
/// with an empty list, not an error, so an empty answer cannot be trusted on its own. USDT has
/// transfers in practically every block: no USDT logs over three blocks means the history is
/// gone.
export async function logsServedAt(client, cfg, blockNumber) {
  const logs = await client.getLogs({ address: cfg.usdt, fromBlock: blockNumber, toBlock: blockNumber + 2n });
  return logs.length > 0;
}

/// USDT on BSC has 18 decimals. `usdt` is rounded half-up to 2 decimals for display; `exact`
/// and `wei` are lossless.
export function money(wei) {
  const v = BigInt(wei);
  const cents = (v + 5n * 10n ** 15n) / 10n ** 16n;
  return { usdt: `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`, exact: formatUnits(v, 18), wei: v.toString() };
}

export const iso = (sec) => (!sec || Number(sec) === 0 ? null : new Date(Number(sec) * 1000).toISOString());
export const lower = (a) => (typeof a === 'string' ? a.toLowerCase() : a);

/// The receipt hash an operator records with JobVault.recordExpense. The skill's helper CLI
/// computes the same value; test/e2e.mjs checks the two agree.
export function receiptHash(cfg, txHash, logIndex) {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }, { type: 'uint256' }],
      [BigInt(cfg.chainId), cfg.usdt, txHash, BigInt(logIndex)],
    ),
  );
}

/// JSON-safe copy of decoded event args.
export function plainArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args ?? {})) out[k] = typeof v === 'bigint' ? v.toString() : v;
  return out;
}

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/// A tiny time-based cache for live reads, so a burst of page views costs one RPC round.
export function ttlCache(ms) {
  const store = new Map();
  return async (key, load) => {
    const hit = store.get(key);
    const now = Date.now();
    if (hit && now - hit.at < ms) return hit.value;
    const value = await load();
    store.set(key, { at: now, value });
    return value;
  };
}
