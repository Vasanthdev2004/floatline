// Counts the distinct Agent ID holders that have sent a successful transaction directly to
// JobVault inside the hackathon submission window. This is the 30-holder gate.
//
//   node scripts/gate-tracker.mjs            # table
//   node scripts/gate-tracker.mjs --json     # the same data as /api/gate
//
// It uses the same index and the same counting code as the server, so the number on the
// website and the number here cannot disagree. A sender counts once, by its first qualifying
// transaction (docs/design/customer-advances.md, section 19, A7): sent straight to JobVault, and
// one that made JobVault check the sender's Agent ID in that same transaction. Calls through
// another contract, a Safe included, do not count.

import { loadConfig } from '../src/config.mjs';
import { createClient, createLogsClient } from '../src/chain.mjs';
import { openDb } from '../src/db.mjs';
import { createIndexer } from '../src/indexer.mjs';
import { createApi } from '../src/api.mjs';

const cfg = loadConfig();
if (!cfg.contractsDeployed) {
  console.error(`No JobVault address in ${cfg.configPath}. Nothing to count until JobVault is deployed.`);
  process.exit(1);
}

const client = createClient(cfg);
const db = openDb(cfg.dbPath);
const indexer = createIndexer({ cfg, db, client, logsClient: createLogsClient(cfg), log: (m) => console.error(m) });
const api = createApi({ cfg, db, client, indexer });

try {
  await indexer.sync();
} catch (err) {
  console.error(`Cannot count: ${err.message}`);
  process.exit(1);
}
const gate = await api.gate();

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(gate, null, 2));
} else {
  const holders = gate.holders ?? [];
  const byDay = gate.cumulativeByDay ?? [];
  console.log(`Window: ${gate.window?.start} to ${gate.window?.end}`);
  console.log(`Contract: ${(gate.contracts ?? [cfg.jobVault]).filter(Boolean).join(', ')} (JobVault)`);
  console.log(`Indexed through block ${gate.indexedThrough}\n`);
  console.log(`Agent ID holders that interacted: ${gate.count} of ${gate.target}  ${gate.reached ? '(gate reached)' : `(${gate.target - gate.count} to go)`}`);
  if (gate.outsideTeam !== undefined) console.log(`Of these, outside TEAM_ADDRESSES: ${gate.outsideTeam}`);
  if (gate.sendersNotCounted) {
    console.log(`Direct senders not counted (no transaction that made JobVault check their Agent ID): ${gate.sendersNotCounted}`);
  }
  if (gate.indirectCalls) console.log(`Transactions whose To was another contract (never counted): ${gate.indirectCalls}`);
  if (byDay.length) {
    console.log('\nCumulative by day (UTC):');
    for (const d of byDay) console.log(`  ${d.date}  ${d.count}`);
  }
  if (holders.length) {
    console.log('\n  #  first interaction         txs  address                                     Agent ID');
    // Under each holder, its first qualifying transaction: on the explorer its From is the wallet.
    holders.forEach((h, i) => {
      console.log(`${String(i + 1).padStart(3)}  ${h.firstInteraction}  ${String(h.transactions ?? '').padStart(3)}  ${h.address}  ${h.agentId ?? ''}${h.team ? '  (team)' : ''}`);
      // What made it count: the JobVault event that checked this wallet's Agent ID.
      const what = h.qualifiedBy ?? 'JobVault';
      console.log(`     first: ${h.firstTx} (${what}), block ${h.firstBlock}`);
    });
  }
}
db.close();
