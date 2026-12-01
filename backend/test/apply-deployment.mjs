// Checks scripts/apply-deployment.mjs against a real forge broadcast file, with no chain and no
// network: it writes only to a temporary folder.
//
// The fixture, test/fixtures/deploy-broadcast-56.json, is the run-latest.json forge wrote when
// script/Deploy.s.sol was broadcast to a local anvil fork of BSC mainnet (chain 56, the real USDT,
// a stand-in Safe at 0x…5AFE, anvil's public first account as deployer). It holds one creation,
// JobVault. Nothing in it was ever sent to BSC.
//
//   node test/apply-deployment.mjs
//
// Needs `forge build` in ../contracts only for the compiler check; without it the script falls
// back to foundry.toml and this test still passes.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(here, '..', 'scripts', 'apply-deployment.mjs');
const FIXTURE = resolve(here, 'fixtures', 'deploy-broadcast-56.json');
const REAL_CONFIG = resolve(here, '..', '..', 'skills', 'floatline', 'config.json');

const VAULT = '0x4151411f3Def4852307e9E5795F197125d13954e';
const VAULT_TX = '0x6ede29ad013959dfbf65add895b9fad23735128ecda8a798fa860496da6bdcf1';
const BLOCK = 136618938;
const SAFE = '0x0000000000000000000000000000000000005aFE';
const ZERO = '0x0000000000000000000000000000000000000000';

const dir = mkdtempSync(join(tmpdir(), 'floatline-apply-'));
const realConfigBefore = readFileSync(REAL_CONFIG);
let passed = 0;

// Without BSC_RPC_URL the script never touches the network.
const env = { ...process.env };
delete env.BSC_RPC_URL;

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, out: stdout };
  } catch (e) {
    return { code: e.status, out: `${e.stdout}${e.stderr}` };
  }
}

function check(name, fn) {
  fn();
  passed++;
  console.log(`ok  ${name}`);
}

/// A config.json like the committed one, with the given line ending. The floatPool field of the
/// retired two-contract design is removed, kept at zero or set, so every case is covered whether
/// or not the committed file still has it.
function freshConfig(name, eol, { floatPool = 'drop' } = {}) {
  const path = join(dir, name);
  let text = readFileSync(REAL_CONFIG, 'utf8').replace(/\r\n/g, '\n');
  const line = /^ {2}"floatPool": "[^"]*",\n/m;
  if (floatPool === 'drop') text = text.replace(line, '');
  else if (line.test(text)) text = text.replace(line, `  "floatPool": "${floatPool}",\n`);
  else text = text.replace(/^( {2}"jobVault": "[^"]*",\n)/m, `$1  "floatPool": "${floatPool}",\n`);
  writeFileSync(path, text.replace(/\n/g, eol));
  return path;
}

function broadcastVariant(name, mutate) {
  const b = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  mutate(b);
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(b, null, 2));
  return path;
}

try {
  check('the fixture is the current Deploy.s.sol: one creation, JobVault, on chain 56', () => {
    const b = JSON.parse(readFileSync(FIXTURE, 'utf8'));
    assert.equal(b.chain, 56);
    assert.deepEqual(b.transactions.map((t) => [t.transactionType, t.contractName]), [['CREATE', 'JobVault']]);
    assert.equal(b.receipts.length, 1);
  });

  check('writes jobVault and deploymentBlock, and only those lines change (CRLF kept)', () => {
    const cfg = freshConfig('crlf.json', '\r\n');
    const before = readFileSync(cfg, 'utf8');
    const out = join(dir, 'manifest.json');
    const r = run(['--broadcast', FIXTURE, '--config', cfg, '--out', out]);
    assert.equal(r.code, 0, r.out);
    const after = readFileSync(cfg, 'utf8');
    const b = before.split('\r\n');
    const a = after.split('\r\n');
    assert.equal(a.length, b.length);
    assert.ok(!after.replace(/\r\n/g, '').includes('\n'), 'every line ending is still CRLF');
    const changed = a.map((line, i) => [b[i], line]).filter(([x, y]) => x !== y);
    assert.deepEqual(changed, [
      [`  "jobVault": "${ZERO}",`, `  "jobVault": "${VAULT}",`],
      ['  "deploymentBlock": 0,', `  "deploymentBlock": ${BLOCK},`],
    ]);
    assert.ok(!('floatPool' in JSON.parse(after)), 'no floatPool field is added');
  });

  check('the manifest has the address, block, deployer, Safe, compiler, commit and links, and no FloatPool', () => {
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    assert.equal(m.chainId, 56);
    assert.deepEqual(Object.keys(m.contracts), ['JobVault']);
    assert.deepEqual({ address: m.contracts.JobVault.address, block: m.contracts.JobVault.block }, { address: VAULT, block: BLOCK });
    assert.equal(m.contracts.JobVault.deployTx, VAULT_TX);
    assert.deepEqual(m.contracts.JobVault.constructorArgs, {
      asset: '0x55d398326f99059fF775485246999027B3197955',
      registry: '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F',
      admin: SAFE,
    });
    assert.equal(m.deploymentBlock, BLOCK);
    assert.equal(m.deployer, '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    assert.equal(m.safe, SAFE);
    assert.match(m.safeSource, /constructor argument/);
    assert.equal(m.asset, '0x55d398326f99059fF775485246999027B3197955');
    assert.equal(m.registry, '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F');
    assert.equal(
      m.contracts.JobVault.encodedConstructorArgs,
      '0x00000000000000000000000055d398326f99059ff775485246999027b319795500000000000000000000000060b9262456de011f7d15a54cdd8c48baaa8b022f0000000000000000000000000000000000000000000000000000000000005afe',
    );
    assert.match(m.compiler.solc, /^0\.8\.26/);
    assert.equal(m.compiler.optimizerRuns, 200);
    assert.match(m.git.commit, /^[0-9a-f]{40}$/);
    assert.equal(m.bscscan.JobVault, `https://bscscan.com/address/${VAULT}#code`);
    assert.equal(m.bscscan.JobVaultDeployTx, `https://bscscan.com/tx/${VAULT_TX}`);
    assert.ok(!JSON.stringify(m).includes('FloatPool'), 'the manifest never mentions FloatPool');
  });

  check('optional merchant, API and website values; LF files stay LF', () => {
    const cfg = freshConfig('lf.json', '\n');
    const r = run([
      '--broadcast', FIXTURE, '--config', cfg, '--out', join(dir, 'm2.json'),
      '--merchant', '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
      '--api-url', 'https://api.example.org/',
      '--website', 'https://floatline-sooty.vercel.app',
    ]);
    assert.equal(r.code, 0, r.out);
    const text = readFileSync(cfg, 'utf8');
    assert.ok(!text.includes('\r'), 'no CR added');
    const c = JSON.parse(text);
    assert.equal(c.jobVault, VAULT);
    assert.equal(c.deploymentBlock, BLOCK);
    assert.equal(c.merchant.address, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    assert.equal(c.apiUrl, 'https://api.example.org');
    assert.equal(c.merchant.baseUrl, 'https://api.example.org');
    assert.equal(c.website, 'https://floatline-sooty.vercel.app');
    assert.deepEqual(c.rpcUrls, JSON.parse(readFileSync(REAL_CONFIG, 'utf8')).rpcUrls);
  });

  check('a config that still has floatPool: left as it is, with a warning only when it is set', () => {
    const zero = freshConfig('fp-zero.json', '\n', { floatPool: ZERO });
    let r = run(['--broadcast', FIXTURE, '--config', zero, '--out', join(dir, 'fp1.json')]);
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(readFileSync(zero, 'utf8')).floatPool, ZERO);
    assert.doesNotMatch(r.out, /still has floatPool/);
    const set = freshConfig('fp-set.json', '\n', { floatPool: '0xc575e0D0336B8FEDB609c725909797EC7d5b884F' });
    r = run(['--broadcast', FIXTURE, '--config', set, '--out', join(dir, 'fp2.json')]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /still has floatPool 0xc575e0D0336B8FEDB609c725909797EC7d5b884F from the retired two-contract design/);
    const c = JSON.parse(readFileSync(set, 'utf8'));
    assert.equal(c.floatPool, '0xc575e0D0336B8FEDB609c725909797EC7d5b884F');
    assert.equal(c.jobVault, VAULT);
  });

  check('--dry-run writes nothing', () => {
    const cfg = freshConfig('dry.json', '\r\n');
    const before = readFileSync(cfg);
    const out = join(dir, 'dry-manifest.json');
    const r = run(['--broadcast', FIXTURE, '--config', cfg, '--out', out, '--dry-run']);
    assert.equal(r.code, 0, r.out);
    assert.ok(readFileSync(cfg).equals(before));
    assert.ok(!existsSync(out));
  });

  check('refuses a chain other than 56 unless --allow-chain, and a config for another chain', () => {
    const other = broadcastVariant('chain-31337.json', (b) => {
      b.chain = 31337;
      for (const t of b.transactions) t.transaction.chainId = '0x7a69';
    });
    const cfg = freshConfig('c56.json', '\r\n');
    let r = run(['--broadcast', other, '--config', cfg, '--out', join(dir, 'x.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /not BSC mainnet \(56\)/);
    r = run(['--broadcast', other, '--config', cfg, '--out', join(dir, 'x.json'), '--allow-chain']);
    assert.equal(r.code, 1);
    assert.match(r.out, /is for chain 56, but the broadcast is from chain 31337/);
    const local = join(dir, 'c31337.json');
    writeFileSync(local, readFileSync(cfg, 'utf8').replace('"chainId": 56', '"chainId": 31337'));
    r = run(['--broadcast', other, '--config', local, '--out', join(dir, 'x.json'), '--allow-chain']);
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(readFileSync(join(dir, 'x.json'), 'utf8')).chainId, 31337);
  });

  check('refuses a dry-run file, a broadcast without receipts, and a reverted deploy', () => {
    const cfg = freshConfig('r.json', '\r\n');
    const noReceipts = broadcastVariant('no-receipts.json', (b) => {
      b.receipts = [];
    });
    let r = run(['--broadcast', noReceipts, '--config', cfg, '--out', join(dir, 'y.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /no receipts/);
    const reverted = broadcastVariant('reverted.json', (b) => {
      b.receipts[0].status = '0x0';
    });
    r = run(['--broadcast', reverted, '--config', cfg, '--out', join(dir, 'y.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /JobVault deployment .* reverted/);
    r = run(['--broadcast', join(dir, 'dry-run', 'run-latest.json'), '--config', cfg, '--out', join(dir, 'y.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /dry-run file/);
    assert.ok(!existsSync(join(dir, 'y.json')));
  });

  check('refuses a broadcast from the retired two-contract design, and any other extra creation', () => {
    const cfg = freshConfig('two.json', '\r\n');
    const before = readFileSync(cfg);
    const twoContracts = broadcastVariant('two-contracts.json', (b) => {
      const pool = structuredClone(b.transactions[0]);
      pool.contractName = 'FloatPool';
      pool.contractAddress = '0xc575e0d0336b8fedb609c725909797ec7d5b884f';
      pool.hash = `0x${'ab'.repeat(32)}`;
      b.transactions.push(pool);
      b.receipts.push({ ...structuredClone(b.receipts[0]), transactionHash: pool.hash, contractAddress: pool.contractAddress });
    });
    let r = run(['--broadcast', twoContracts, '--config', cfg, '--out', join(dir, 'two-manifest.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /also creates FloatPool/);
    assert.match(r.out, /retired two-contract design/);
    const extra = broadcastVariant('extra.json', (b) => {
      b.transactions.push({ ...structuredClone(b.transactions[0]), contractName: 'Something', hash: `0x${'cd'.repeat(32)}` });
    });
    r = run(['--broadcast', extra, '--config', cfg, '--out', join(dir, 'two-manifest.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /also creates Something/);
    const twoVaults = broadcastVariant('two-vaults.json', (b) => {
      b.transactions.push({ ...structuredClone(b.transactions[0]), hash: `0x${'ef'.repeat(32)}` });
    });
    r = run(['--broadcast', twoVaults, '--config', cfg, '--out', join(dir, 'two-manifest.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Expected one JobVault deployment in the broadcast, found 2/);
    assert.ok(readFileSync(cfg).equals(before));
    assert.ok(!existsSync(join(dir, 'two-manifest.json')));
  });

  check('refuses a different asset than config.json names', () => {
    const cfg = freshConfig('asset.json', '\r\n');
    const wrong = broadcastVariant('wrong-asset.json', (b) => {
      for (const t of b.transactions) t.arguments[0] = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
    });
    const r = run(['--broadcast', wrong, '--config', cfg, '--out', join(dir, 'z.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /deployed with asset/);
  });

  check('refuses to replace an address already set unless --replace', () => {
    const cfg = join(dir, 'crlf.json'); // already holds VAULT from the second check
    const again = run(['--broadcast', FIXTURE, '--config', cfg, '--out', join(dir, 'manifest.json')]);
    assert.equal(again.code, 0, `the same deployment applies again: ${again.out}`);
    const second = broadcastVariant('second.json', (b) => {
      b.transactions[0].contractAddress = '0x1111111111111111111111111111111111111111';
      b.receipts[0].contractAddress = '0x1111111111111111111111111111111111111111';
    });
    let r = run(['--broadcast', second, '--config', cfg, '--out', join(dir, 'manifest.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /already has jobVault/);
    r = run(['--broadcast', second, '--config', cfg, '--out', join(dir, 'manifest.json'), '--replace']);
    assert.equal(r.code, 0, r.out);
    assert.equal(JSON.parse(readFileSync(cfg, 'utf8')).jobVault, '0x1111111111111111111111111111111111111111');
  });

  check('rejects a plain http API URL and a malformed merchant', () => {
    const cfg = freshConfig('bad.json', '\r\n');
    let r = run(['--broadcast', FIXTURE, '--config', cfg, '--out', join(dir, 'w.json'), '--api-url', 'http://api.example.org']);
    assert.equal(r.code, 1);
    assert.match(r.out, /https URL/);
    r = run(['--broadcast', FIXTURE, '--config', cfg, '--out', join(dir, 'w.json'), '--merchant', 'team.ai']);
    assert.equal(r.code, 1);
    assert.match(r.out, /0x wallet address/);
  });

  check('--tx (the launch page route): needs a well-formed hash, BSC_RPC_URL, and no --broadcast with it', () => {
    const cfg = freshConfig('tx.json', '\n');
    let r = run(['--tx', '0x1234', '--config', cfg, '--out', join(dir, 't.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /--tx must be a transaction hash/);
    r = run(['--tx', VAULT_TX, '--broadcast', FIXTURE, '--config', cfg, '--out', join(dir, 't.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /not both/);
    r = run(['--tx', VAULT_TX, '--config', cfg, '--out', join(dir, 't.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /--tx reads the deploy transaction from the chain: put the RPC URL in BSC_RPC_URL/);
    r = run(['--config', cfg, '--out', join(dir, 't.json')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /--broadcast <path to run-latest.json> or --tx/);
    assert.equal(existsSync(join(dir, 't.json')), false);
  });

  check('the real skills/floatline/config.json was not touched', () => {
    assert.ok(readFileSync(REAL_CONFIG).equals(realConfigBefore));
  });

  console.log(`\n${passed} checks passed`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
