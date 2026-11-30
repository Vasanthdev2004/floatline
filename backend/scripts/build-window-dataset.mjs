// Builds the "agent-id-registrations-window" dataset: every Agent ID claimed since the hackathon
// opened, per UTC day and per hour, with the handle-length mix, read from the registry's own logs.
// It is the one dataset priced above 1 USDT, because it is the one that takes real work to build:
// thousands of log queries over a window of millions of blocks, from a node that keeps that history.
//
//   DATASET_RPC_URL=<keyed rpc with full log history> node scripts/build-window-dataset.mjs
//
// Environment:
//   DATASET_RPC_URL     the node to read (default: a public node, which will be refused, see below)
//   DATASET_SINCE       window start, ISO time (default: the hackathon opening, 2026-11-18T08:00:00Z)
//   DATASET_LOG_CHUNK   blocks per log query (default 5000)
//   DATASET_CONCURRENCY requests in flight at once (default 4; lower it for a rate-limited node)
//   DATASET_OUT         where to write (default: backend/datasets)
//   DATASET_MIN_HOURS   shortest window accepted (default 24; lower only to test on a short window)
//
// It never writes a partial window. Many public BSC nodes keep logs for a day or two and answer
// older queries with an empty list instead of an error, so before reading anything it proves that
// the node serves logs at the first block of the window, and checks again after reading. A node
// that fails either check is refused with a plain message. The output is aggregates only: no
// handles and no wallet addresses.
//
// It writes datasets/agent-id-registrations-window.json and adds or updates its own entry in
// datasets/catalog.json, leaving the other entries as they are.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createPublicClient, http, decodeAbiParameters, toHex } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(process.env.DATASET_OUT || resolve(here, '..', 'datasets'));
const RPC = process.env.DATASET_RPC_URL || 'https://bsc-rpc.publicnode.com';
const SINCE = process.env.DATASET_SINCE || '2026-11-18T08:00:00Z';
const CHUNK = BigInt(process.env.DATASET_LOG_CHUNK || 5_000);
const PARALLEL = Math.max(1, Number(process.env.DATASET_CONCURRENCY || 4));
const ID = 'agent-id-registrations-window';
const FILE = `${ID}.json`;
const PRICE = '1.50';
const VERSION = 1;
const REGISTRY = '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const ZERO_TOPIC = `0x${'0'.repeat(64)}`;
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// Emitted by the registry next to each mint; its data is the claimed handle as a string.
const HANDLE_TOPIC = '0x663d34a86c6277aafbd5c6912c96cc5df091e6702ea3ea91b8f378adcbd8a5e5';

const client = createPublicClient({ transport: http(RPC, { timeout: 30_000, retryCount: 3 }) });
const isoTime = (ts) => new Date(ts * 1000).toISOString();
// The node's host only: a keyed endpoint carries its key in the path or query, which must not leak.
const rpcHost = (() => {
  try {
    return new URL(RPC).host;
  } catch {
    return 'unknown';
  }
})();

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

/// First block whose timestamp is >= ts, by bisection on block headers.
async function blockAtOrAfter(ts, head) {
  let lo = 1n;
  let hi = head.number;
  const guess = head.number - BigInt(Math.ceil((Number(head.timestamp) - ts) / 0.45));
  if (guess > 1n && guess < head.number) {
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

const tsOf = async (n) => Number((await client.getBlock({ blockNumber: n })).timestamp);

/// First block in [floor, ceil] whose timestamp is >= ts, searched from a guess: step outward until
/// the guess is bracketed, then bisect. With a guess from the window's average block time this takes
/// a handful of header reads instead of a full bisection from block 1.
async function boundary(ts, guess, floor, ceil) {
  const g = guess < floor ? floor : guess > ceil ? ceil : guess;
  let lo;
  let hi;
  if ((await tsOf(g)) < ts) {
    lo = g;
    for (let step = 64n; ; step *= 2n) {
      const n = lo + step > ceil ? ceil : lo + step;
      if ((await tsOf(n)) >= ts) {
        hi = n;
        break;
      }
      lo = n;
    }
  } else {
    hi = g;
    for (let step = 64n; ; step *= 2n) {
      if (hi === floor) return floor;
      const n = hi - step < floor ? floor : hi - step;
      if ((await tsOf(n)) < ts) {
        lo = n;
        break;
      }
      hi = n;
    }
  }
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if ((await tsOf(mid)) < ts) lo = mid;
    else hi = mid;
  }
  return hi;
}

/// USDT has transfers in practically every block, so an empty answer over three blocks means the
/// node has dropped the logs at that height.
async function logsServedAt(n) {
  try {
    const logs = await client.getLogs({ address: USDT, fromBlock: n, toBlock: n + 2n });
    return logs.length > 0;
  } catch {
    return false;
  }
}

function refuse(message) {
  console.error(message);
  process.exit(2);
}

async function main() {
  const sinceTs = Math.floor(Date.parse(SINCE) / 1000);
  if (!Number.isFinite(sinceTs)) refuse(`DATASET_SINCE is not a time: ${SINCE}`);
  const chainId = await client.getChainId();
  if (chainId !== 56) refuse(`Expected BSC mainnet (56), got chain ${chainId}.`);
  const head = await client.getBlock();
  // The window ends at the last whole UTC hour, so every hour in it is complete.
  const endTs = Math.floor(Number(head.timestamp) / 3600) * 3600;
  const minHours = Number(process.env.DATASET_MIN_HOURS || 24); // lowered only to test the script on a short window
  if (endTs - sinceTs < minHours * 3600) refuse(`The window is shorter than ${minHours} hours; set DATASET_SINCE earlier.`);

  const fromBlock = await blockAtOrAfter(sinceTs, head);
  const endBlock = await blockAtOrAfter(endTs, head); // first block of the hour after the window
  const toBlock = endBlock - 1n;
  console.log(`window ${isoTime(sinceTs)} .. ${isoTime(endTs)}, blocks ${fromBlock} .. ${toBlock}, node ${rpcHost}`);
  if (!(await logsServedAt(fromBlock)))
    refuse(
      `Refused: ${rpcHost} does not serve event logs at block ${fromBlock} (${isoTime(sinceTs)}). ` +
        'Public BSC nodes keep logs for a day or two. Set DATASET_RPC_URL to a node with full log history.',
    );

  // Hour boundaries, so each claim lands in the UTC hour of its block.
  const hourStarts = [];
  for (let t = Math.ceil(sinceTs / 3600) * 3600; t < endTs; t += 3600) hourStarts.push(t);
  const fromTs = await tsOf(fromBlock);
  const perBlock = (endTs - fromTs) / Number(endBlock - fromBlock);
  const hourBlocks = await pool(hourStarts, PARALLEL, (t) => boundary(t, fromBlock + BigInt(Math.round((t - fromTs) / perBlock)), fromBlock, endBlock));

  const ranges = [];
  for (let a = fromBlock; a <= toBlock; a += CHUNK) ranges.push([a, a + CHUNK - 1n > toBlock ? toBlock : a + CHUNK - 1n]);
  let done = 0;
  const logs = (
    await pool(ranges, PARALLEL, async ([a, b]) => {
      const part = await client.getLogs({ address: REGISTRY, fromBlock: a, toBlock: b });
      if (++done % 100 === 0) console.log(`  registry logs ${done}/${ranges.length}`);
      return part;
    })
  ).flat();
  // The node can drop old history while this runs: prove the start is still served.
  if (!(await logsServedAt(fromBlock))) refuse('Refused: the node dropped the start of the window while reading. Run again on a node with full log history.');

  const hourOf = (n) => {
    let lo = 0;
    let hi = hourBlocks.length - 1;
    if (n < hourBlocks[0]) return isoTime(sinceTs).slice(0, 13); // the part-hour before the first boundary
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (hourBlocks[mid] <= n) lo = mid;
      else hi = mid - 1;
    }
    return isoTime(hourStarts[lo]).slice(0, 13);
  };
  const perHour = new Map();
  const lengths = {};
  let claims = 0;
  let handles = 0;
  for (const l of logs) {
    if (l.topics[0] === TRANSFER_TOPIC && l.topics[1] === ZERO_TOPIC) {
      const h = hourOf(l.blockNumber);
      perHour.set(h, (perHour.get(h) || 0) + 1);
      claims++;
    } else if (l.topics[0] === HANDLE_TOPIC) {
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

  const hours = [isoTime(sinceTs).slice(0, 13), ...hourStarts.map((t) => isoTime(t).slice(0, 13))].filter((h, i, a) => a.indexOf(h) === i);
  const hourly = hours.map((h) => ({ hourUTC: `${h}:00Z`, claims: perHour.get(h) || 0 }));
  const perDay = new Map();
  for (const h of hourly) perDay.set(h.hourUTC.slice(0, 10), (perDay.get(h.hourUTC.slice(0, 10)) || 0) + h.claims);
  let running = 0;
  const daily = [...perDay.entries()].map(([date, n]) => ({ date, claims: n, cumulative: (running += n) }));
  const busiest = [...hourly].sort((a, b) => b.claims - a.claims || a.hourUTC.localeCompare(b.hourUTC)).slice(0, 5);
  const sorted = Object.keys(lengths).map(Number).sort((a, b) => a - b);
  const sample = daily.length > 1 ? daily[1] : daily[0];
  // The sample day's first and last block, clipped to the window (the first and last days can be part-days).
  const dayTs = Math.floor(Date.parse(`${sample.date}T00:00:00Z`) / 1000);
  const blockAt = (t) => (t <= sinceTs ? fromBlock : t >= endTs ? endBlock : hourBlocks[hourStarts.indexOf(t)]);
  const sampleFrom = blockAt(dayTs);
  const sampleTo = blockAt(dayTs + 86400) - 1n;

  const body = {
    id: ID,
    version: VERSION,
    title: `Agent ID claims since ${isoTime(sinceTs).slice(0, 10)}, per day and per hour`,
    chain: 'BNB Smart Chain (56)',
    generatedAt: new Date().toISOString(),
    window: { fromUTC: isoTime(sinceTs), toUTC: isoTime(endTs), fromBlock: Number(fromBlock), toBlock: Number(toBlock) },
    contract: REGISTRY,
    method:
      'Read every log of the Agent ID registry in the window, in block ranges, from one node that was shown to serve logs at the first block of the window before and after reading. ' +
      'A claim is an ERC-721 Transfer log from the zero address (a mint), placed in the UTC hour of its block; hour boundaries were found by bisection on block timestamps. ' +
      'Handle lengths come from decoding the handle string in each handle-registration log; the handles themselves are not kept.',
    provenance: { rpcHost, logQueries: ranges.length, blocksPerQuery: Number(CHUNK), logsRead: logs.length, script: 'backend/scripts/build-window-dataset.mjs' },
    totals: { claims, handlesCounted: handles, days: daily.length, hours: hourly.length },
    daily,
    busiestHours: busiest,
    hourly,
    handleLengths: sorted.map((n) => ({ length: n, count: lengths[n], share: handles ? Number((lengths[n] / handles).toFixed(4)) : 0 })),
    sampleQuery: {
      what: `Reproduce the ${sample.date} count (${sample.claims}): count the logs this JSON-RPC call returns. Split the range if your node limits it.`,
      request: {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_getLogs',
        params: [{ address: REGISTRY, fromBlock: toHex(sampleFrom), toBlock: toHex(sampleTo), topics: [TRANSFER_TOPIC, ZERO_TOPIC] }],
      },
    },
    notes: [
      'One Agent ID per Binance user, so each claim is one user.',
      'The registry is non-transferable; counts are mints only.',
      'Aggregates only: no handles and no wallet addresses.',
      `Priced at ${PRICE} USDT for the work it takes: ${ranges.length} log queries over ${Number(toBlock - fromBlock + 1n).toLocaleString('en-US')} blocks from a node that keeps the full history.`,
    ],
  };
  // A fingerprint of the counts, so two builds of the same window can be compared.
  body.provenance.countsSha256 = createHash('sha256').update(JSON.stringify({ hourly, handleLengths: body.handleLengths })).digest('hex');

  mkdirSync(OUT, { recursive: true });
  writeFileSync(resolve(OUT, FILE), `${JSON.stringify(body, null, 2)}\n`);
  const catalogPath = resolve(OUT, 'catalog.json');
  const catalog = existsSync(catalogPath) ? JSON.parse(readFileSync(catalogPath, 'utf8')) : [];
  const entry = {
    id: ID,
    title: `Agent ID claims since ${isoTime(sinceTs).slice(0, 10)} (${daily.length} ${daily.length === 1 ? 'day' : 'days'}, ${claims.toLocaleString('en-US')} claims)`,
    description: `Every Agent ID claimed from ${isoTime(sinceTs)} to ${isoTime(endTs)} UTC, per day and per hour, with the busiest hours and the handle-length mix. Built from ${ranges.length} registry log queries; includes the exact query to reproduce one day. Aggregates only.`,
    priceUSDT: PRICE,
    file: FILE,
  };
  const at = catalog.findIndex((d) => d.id === ID);
  if (at >= 0) catalog[at] = entry;
  else catalog.push(entry);
  writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(`wrote ${FILE}: ${claims} claims over ${daily.length} day(s), ${ranges.length} log queries; catalog has ${catalog.length} datasets`);
}

main().catch((e) => {
  console.error(e.shortMessage ?? e.message ?? e);
  process.exit(1);
});
