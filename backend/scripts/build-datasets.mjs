// Builds the merchant's datasets from public BSC data and writes datasets/*.json plus
// datasets/catalog.json. Everything is read over RPC; nothing is invented, and each file's
// "method" field says exactly how its numbers were obtained.
//
//   node scripts/build-datasets.mjs
//   DATASET_RPC_URL=<rpc> node scripts/build-datasets.mjs
//
// About log history: many public BSC nodes only keep event logs for the last few hours and
// answer older queries with an empty list instead of an error. This script never trusts an
// empty answer: it first checks, with a contract that has transfers in every block (USDT),
// how far back the node really serves logs. The Agent ID datasets then cover the last 7 full
// UTC days if the node has them, or otherwise only the recent whole hours it can prove, and
// their titles say which. Point DATASET_RPC_URL at a node with full log history (a keyed
// provider endpoint) to get the 7-day versions.
//
// The datasets are aggregates only: no handles and no wallet addresses of holders.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, parseAbi, decodeAbiParameters, formatUnits } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', 'datasets');
const RPC = process.env.DATASET_RPC_URL || 'https://bsc-rpc.publicnode.com';
const DAYS = Number(process.env.DATASET_DAYS || 7);
const CHUNK = BigInt(process.env.DATASET_LOG_CHUNK || 10_000);
const REGISTRY = '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const ZERO_TOPIC = `0x${'0'.repeat(64)}`;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// Emitted by the registry next to each mint; its data is the claimed handle as a string.
const HANDLE_TOPIC = '0x663d34a86c6277aafbd5c6912c96cc5df091e6702ea3ea91b8f378adcbd8a5e5';

const client = createPublicClient({ transport: http(RPC, { timeout: 30_000, retryCount: 3 }) });
const ERC20 = parseAbi(['function totalSupply() view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)']);

const isoTime = (ts) => new Date(ts * 1000).toISOString();
const day = (ts) => isoTime(ts).slice(0, 10);
const write = (name, obj) => writeFileSync(resolve(OUT, name), `${JSON.stringify(obj, null, 2)}\n`);

async function pool(items, limit, fn) {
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

/// First block whose timestamp is >= ts, by bisection.
async function blockAtOrAfter(ts, head) {
  let lo = 1n;
  let hi = head.number;
  const guess = head.number - BigInt(Math.ceil((Number(head.timestamp) - ts) / 0.4));
  if (guess > 1n) {
    const b = await client.getBlock({ blockNumber: guess });
    if (Number(b.timestamp) < ts) lo = guess;
    else hi = guess;
  }
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const b = await client.getBlock({ blockNumber: mid });
    if (Number(b.timestamp) < ts) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

/// Does this node really serve logs at this height? USDT has transfers in practically every
/// block, so an empty answer over three blocks means the node has dropped that history.
async function logsServedAt(n) {
  try {
    const logs = await client.getLogs({ address: USDT, fromBlock: n, toBlock: n + 2n });
    return logs.length > 0;
  } catch {
    return false;
  }
}

/// Earliest block in [lo, hi] from which the node serves logs (hi is known to be served).
async function earliestServed(lo, hi) {
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await logsServedAt(mid)) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const head = await client.getBlock();
  const headTs = Number(head.timestamp);
  const chainId = await client.getChainId();
  if (chainId !== 56) throw new Error(`expected BSC mainnet (56), got chain ${chainId}`);
  const catalog = [];
  const base = { chain: 'BNB Smart Chain (56)', generatedAt: new Date().toISOString(), source: 'Read directly from a BSC RPC node.' };

  // The 7 full UTC days before today.
  const endTs = Math.floor(headTs / 86400) * 86400;
  const startTs = endTs - DAYS * 86400;
  const days = Array.from({ length: DAYS }, (_, i) => day(startTs + i * 86400));
  const dayStartBlocks = [];
  for (let i = 0; i <= DAYS; i++) dayStartBlocks.push(await blockAtOrAfter(startTs + i * 86400, head));
  console.log(`7-day window ${days[0]} .. ${days[DAYS - 1]} (UTC), blocks ${dayStartBlocks[0]} .. ${dayStartBlocks[DAYS] - 1n}`);

  // ── Agent ID claims and handle lengths ──
  // Buckets are whole days if the node has the logs, otherwise the recent whole hours it has.
  let buckets = null; // [{ label, fromTs, fromBlock }] plus a closing boundary
  let granularity = null;
  if (!(await logsServedAt(head.number - 10n))) {
    console.log('  this node does not serve logs at all; skipping the Agent ID datasets');
  } else if (await logsServedAt(dayStartBlocks[0])) {
    granularity = 'day';
    buckets = days.map((d, i) => ({ label: d, fromTs: startTs + i * 86400, fromBlock: dayStartBlocks[i] }));
    buckets.push({ label: null, fromTs: endTs, fromBlock: dayStartBlocks[DAYS] });
  } else {
    const first = await earliestServed(dayStartBlocks[0], head.number - 10n);
    const firstTs = Number((await client.getBlock({ blockNumber: first })).timestamp);
    // Leave a margin: the node keeps dropping old logs while this script runs.
    const hourStart = Math.ceil((firstTs + 900) / 3600) * 3600;
    const hourEnd = Math.floor(headTs / 3600) * 3600;
    const hours = (hourEnd - hourStart) / 3600;
    console.log(`  node serves logs only from block ${first} (${isoTime(firstTs)}): ${hours} whole hour(s) available`);
    if (hours >= 2) {
      granularity = 'hour';
      buckets = [];
      for (let t = hourStart; t <= hourEnd; t += 3600) buckets.push({ label: t < hourEnd ? isoTime(t).slice(0, 13) + ':00Z' : null, fromTs: t, fromBlock: await blockAtOrAfter(t, head) });
    } else {
      console.log('  fewer than 2 whole hours of logs; skipping the Agent ID datasets');
    }
  }

  if (buckets) {
    const fromBlock = buckets[0].fromBlock;
    const toBlock = buckets[buckets.length - 1].fromBlock - 1n;
    const labels = buckets.slice(0, -1).map((b) => b.label);
    const bucketOf = (n) => {
      let i = 0;
      while (i + 2 < buckets.length && n >= buckets[i + 1].fromBlock) i++;
      return labels[i];
    };
    const ranges = [];
    for (let a = fromBlock; a <= toBlock; a += CHUNK) ranges.push([a, a + CHUNK - 1n > toBlock ? toBlock : a + CHUNK - 1n]);
    let done = 0;
    const logs = (
      await pool(ranges, 4, async ([a, b]) => {
        const part = await client.getLogs({ address: REGISTRY, fromBlock: a, toBlock: b });
        if (++done % 20 === 0) console.log(`  registry logs ${done}/${ranges.length}`);
        return part;
      })
    ).flat();
    // The history can be dropped mid-run. Re-check the oldest block before trusting the counts.
    if (!(await logsServedAt(fromBlock))) throw new Error('the node dropped the start of the window while reading; run again');

    const claims = Object.fromEntries(labels.map((l) => [l, 0]));
    const lengths = {};
    let handles = 0;
    for (const l of logs) {
      if (l.topics[0] === TRANSFER_TOPIC && l.topics[1] === ZERO_TOPIC) claims[bucketOf(l.blockNumber)]++;
      else if (l.topics[0] === HANDLE_TOPIC) {
        try {
          const [handle] = decodeAbiParameters([{ type: 'string' }], l.data);
          const n = [...handle].length;
          lengths[n] = (lengths[n] || 0) + 1;
          handles++;
        } catch {
          // not the shape we expect; skip
        }
      }
    }
    const totalClaims = Object.values(claims).reduce((a, b) => a + b, 0);
    const span = `${isoTime(buckets[0].fromTs)} to ${isoTime(buckets[buckets.length - 1].fromTs)}`;
    const windowInfo = { fromUTC: isoTime(buckets[0].fromTs), toUTC: isoTime(buckets[buckets.length - 1].fromTs), fromBlock: Number(fromBlock), toBlock: Number(toBlock) };
    const limitNote =
      granularity === 'hour'
        ? [`This file covers only ${labels.length} whole hours: the node it was built from keeps event logs for a few hours. It is not a daily or weekly figure.`]
        : [];
    console.log(`  ${totalClaims} claims, ${handles} handles, per ${granularity}`);

    write('agent-id-claims.json', {
      id: 'agent-id-claims',
      title: `Agent ID claims per ${granularity}, ${span} (UTC)`,
      ...base,
      window: windowInfo,
      contract: REGISTRY,
      method: `Counted ERC-721 Transfer logs from the zero address (mints) emitted by the Agent ID registry, grouped by the UTC ${granularity} of the block. Before counting, the node was checked to really serve logs for the whole window.`,
      granularity,
      totalClaims,
      claims: labels.map((l) => ({ [granularity]: l, claims: claims[l] })),
      notes: ['One Agent ID per Binance user, so each claim is one user.', 'Counts are mints only; the registry is non-transferable.', ...limitNote],
    });
    catalog.push({
      id: 'agent-id-claims',
      title: `Agent ID claims per ${granularity} (${labels.length} ${granularity}s)`,
      description: `How many Agent IDs were claimed in each ${granularity} from ${span} UTC, counted from the registry's mint logs.`,
      priceUSDT: '0.25',
      file: 'agent-id-claims.json',
    });

    const sorted = Object.keys(lengths).map(Number).sort((a, b) => a - b);
    write('agent-id-handle-lengths.json', {
      id: 'agent-id-handle-lengths',
      title: `Agent ID handle length distribution, ${span} (UTC)`,
      ...base,
      window: windowInfo,
      contract: REGISTRY,
      method: 'Decoded the handle string from each handle-registration log of the Agent ID registry in the window and counted handles by character length. Handles themselves are not included.',
      handlesCounted: handles,
      distribution: sorted.map((n) => ({ length: n, count: lengths[n], share: handles ? Number((lengths[n] / handles).toFixed(4)) : 0 })),
      shortest: sorted[0] ?? null,
      longest: sorted[sorted.length - 1] ?? null,
      notes: limitNote,
    });
    catalog.push({
      id: 'agent-id-handle-lengths',
      title: `Agent ID handle lengths (${handles} handles)`,
      description: `Distribution of handle lengths among Agent IDs claimed from ${span} UTC. Aggregate counts only, no handles.`,
      priceUSDT: '0.15',
      file: 'agent-id-handle-lengths.json',
    });
  } else {
    for (const f of ['agent-id-claims.json', 'agent-id-handle-lengths.json']) if (existsSync(resolve(OUT, f))) rmSync(resolve(OUT, f));
  }

  // ── network activity per day: block headers only, no logs needed ──
  const SAMPLES_PER_DAY = 48;
  const sampleBlocks = [];
  for (let i = 0; i < DAYS; i++) {
    const a = dayStartBlocks[i];
    const span = dayStartBlocks[i + 1] - a;
    for (let s = 0; s < SAMPLES_PER_DAY; s++) sampleBlocks.push({ dayIndex: i, n: a + (span * BigInt(s)) / BigInt(SAMPLES_PER_DAY) });
  }
  const sampled = await pool(sampleBlocks, 6, async (s) => ({ ...s, block: await client.getBlock({ blockNumber: s.n }) }));
  const network = days.map((d, i) => {
    const mine = sampled.filter((s) => s.dayIndex === i).map((s) => s.block);
    const avg = (f) => mine.reduce((a, b) => a + f(b), 0) / mine.length;
    const blocks = Number(dayStartBlocks[i + 1] - dayStartBlocks[i]);
    const txPerBlock = avg((b) => b.transactions.length);
    return {
      date: d,
      blocks,
      avgBlockTimeSeconds: Number((86400 / blocks).toFixed(3)),
      sampledBlocks: mine.length,
      avgTransactionsPerBlock: Number(txPerBlock.toFixed(1)),
      estimatedTransactions: Math.round(txPerBlock * blocks),
      avgGasUsedRatio: Number(avg((b) => Number(b.gasUsed) / Number(b.gasLimit)).toFixed(4)),
    };
  });
  write('bsc-network-activity-7d.json', {
    id: 'bsc-network-activity-7d',
    title: `BSC network activity per day, ${days[0]} to ${days[DAYS - 1]}`,
    ...base,
    window: { fromUTC: `${days[0]}T00:00:00Z`, toUTC: `${day(endTs)}T00:00:00Z`, fromBlock: Number(dayStartBlocks[0]), toBlock: Number(dayStartBlocks[DAYS] - 1n) },
    method: `Block counts are exact (the first block of each UTC day was found by bisection on block timestamps). The per-block averages come from ${SAMPLES_PER_DAY} evenly spaced blocks per day, so transaction totals are estimates: average transactions per sampled block times the exact block count.`,
    days: network,
  });
  catalog.push({
    id: 'bsc-network-activity-7d',
    title: `BSC network activity per day (${days[0]} to ${days[DAYS - 1]})`,
    description: 'Blocks per day, average block time, and sampled transactions per block and gas usage for the last 7 full UTC days.',
    priceUSDT: '0.20',
    file: 'bsc-network-activity-7d.json',
  });

  // ── stablecoin supply snapshot: current state only ──
  const tokens = [
    ['USDT', USDT],
    ['USDC', '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d'],
    ['USD1', '0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d'],
    ['U', '0xcE24439F2D9C6a2289F741120FE202248B666666'],
  ];
  const supplies = [];
  for (const [label, address] of tokens) {
    try {
      const [supply, decimals, symbol] = await Promise.all([
        client.readContract({ address, abi: ERC20, functionName: 'totalSupply', blockNumber: head.number }),
        client.readContract({ address, abi: ERC20, functionName: 'decimals', blockNumber: head.number }),
        client.readContract({ address, abi: ERC20, functionName: 'symbol', blockNumber: head.number }),
      ]);
      supplies.push({ token: label, onChainSymbol: symbol, address, decimals, totalSupply: formatUnits(supply, decimals), totalSupplyRaw: supply.toString() });
    } catch (e) {
      console.log(`  skipped ${label}: ${e.shortMessage ?? e.message}`);
    }
  }
  write('bsc-stablecoin-supply.json', {
    id: 'bsc-stablecoin-supply',
    title: `Stablecoin supply on BSC at block ${head.number}`,
    ...base,
    block: Number(head.number),
    blockTimeUTC: isoTime(headTs),
    method: 'Called totalSupply(), decimals() and symbol() on each token contract at the one block above.',
    tokens: supplies,
    notes: ['Supply on BSC only; these tokens also exist on other chains.', 'totalSupply is as the contract reports it and can include tokens held by the issuer.'],
  });
  catalog.push({
    id: 'bsc-stablecoin-supply',
    title: 'Stablecoin supply on BSC (snapshot)',
    description: `Total supply of ${supplies.map((s) => s.token).join(', ')} on BSC at block ${head.number} (${isoTime(headTs)}).`,
    priceUSDT: '0.10',
    file: 'bsc-stablecoin-supply.json',
  });

  // Keep entries this script does not build (the window dataset has its own script), as long as
  // their files are still there.
  const mine = new Set(['agent-id-claims', 'agent-id-handle-lengths', 'bsc-network-activity-7d', 'bsc-stablecoin-supply']);
  const catalogPath = resolve(OUT, 'catalog.json');
  if (existsSync(catalogPath)) {
    for (const d of JSON.parse(readFileSync(catalogPath, 'utf8'))) if (!mine.has(d.id) && existsSync(resolve(OUT, d.file))) catalog.push(d);
  }
  write('catalog.json', catalog);
  console.log(`wrote ${catalog.length} datasets to ${OUT}: ${catalog.map((c) => c.id).join(', ')}`);
}

main().catch((e) => {
  console.error(e.shortMessage ?? e.message ?? e);
  process.exit(1);
});
