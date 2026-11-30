// Counts the distinct Agent ID holders that have sent a successful transaction directly to
// JobVault or FloatPool inside the hackathon submission window. This is the 30-holder gate.
//
//   node scripts/gate-tracker.mjs            # table
//   node scripts/gate-tracker.mjs --json     # the same data as /api/gate
//
// It uses the same index and the same counting code as the server, so the number on the
// website and the number here cannot disagree.

import { loadConfig } from '../src/config.mjs';
import { createClient, createLogsClient } from '../src/chain.mjs';
import { openDb } from '../src/db.mjs';
import { createIndexer } from '../src/indexer.mjs';
import { createApi } from '../src/api.mjs';

const cfg = loadConfig();
if (!cfg.contractsDeployed) {
  console.error(`No JobVault / FloatPool address in ${cfg.configPath}. Nothing to count until the contracts are deployed.`);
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
  console.log(`Window: ${gate.window.start} to ${gate.window.end}`);
  console.log(`Contracts: ${gate.contracts.join(', ')}`);
  console.log(`Indexed through block ${gate.indexedThrough}\n`);
  console.log(`Agent ID holders that interacted: ${gate.count} of ${gate.target}  ${gate.reached ? '(gate reached)' : `(${gate.target - gate.count} to go)`}`);
  if (gate.sendersWithoutAgentId) console.log(`Senders without an Agent ID (not counted): ${gate.sendersWithoutAgentId}`);
  if (gate.holderLookupUnavailable) {
    console.log(`Senders the Agent ID registry could not be read for (in neither number, asked again next run): ${gate.holderLookupUnavailable}`);
  }
  if (gate.cumulativeByDay.length) {
    console.log('\nCumulative by day (UTC):');
    for (const d of gate.cumulativeByDay) console.log(`  ${d.date}  ${d.count}`);
  }
  if (gate.holders.length) {
    console.log('\n  #  first interaction         txs  address                                     Agent ID');
    // Under each holder, its first qualifying transaction: on the explorer its From is the wallet.
    gate.holders.forEach((h, i) => {
      console.log(`${String(i + 1).padStart(3)}  ${h.firstInteraction}  ${String(h.transactions).padStart(3)}  ${h.address}  ${h.agentId ?? ''}`);
      console.log(`     first: ${h.firstTx} to ${h.firstTxContract}, block ${h.firstBlock}`);
    });
  }
}
db.close();
