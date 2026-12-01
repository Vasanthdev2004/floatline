// Records a finished deployment: reads the broadcast file forge wrote for script/Deploy.s.sol, or
// the deploy transaction itself, and puts the JobVault address where the rest of the project
// reads it. There is one contract.
//
//   npm run apply:deployment -- --broadcast ../contracts/broadcast/Deploy.s.sol/56/run-latest.json \
//     [--merchant 0x...] [--api-url https://...] [--website https://...]
//   npm run apply:deployment -- --tx 0x<deploy transaction hash> [the same options]
//
// --tx is for a JobVault deployed from a browser wallet by the launch page (npm run launch): there
// is no broadcast file, so the transaction and its receipt are read from the chain at BSC_RPC_URL.
//
// It writes exactly two files and nothing else:
//
//   skills/floatline/config.json   jobVault and deploymentBlock (the block JobVault was deployed
//                                  in), plus merchant.address, apiUrl and merchant.baseUrl, and
//                                  website when those flags are given. Only those values change:
//                                  every other field, the key order, the indentation and the line
//                                  endings stay exactly as they were.
//   deployments/bsc-mainnet.json   the deployment manifest that gets committed: address, deploy
//                                  transaction and block, deployer, Safe, token, registry,
//                                  compiler settings, constructor arguments, git commit, links.
//
// A broadcast that creates anything besides one JobVault (a FloatPool from the retired
// two-contract design, say) is refused.
//
// Options:
//   --broadcast <file>   forge's run-latest.json from the run with --broadcast
//   --tx <hash>          the JobVault deploy transaction, read from BSC_RPC_URL (one of the two
//                        is required). Its creation code must match this build byte for byte.
//   --deploy-commit <sha>  with --tx: the commit the deploy was built from (the launch page
//                        passes it); contracts/ must be the same at HEAD
//   --merchant <0x...>   the team wallet that receives dataset payments
//   --api-url <url>      where the backend is served; sets apiUrl and merchant.baseUrl, because
//                        the merchant routes are on the same server
//   --website <url>      where the website is served
//   --allow-chain        accept a broadcast from a chain other than 56 (a local rehearsal)
//   --config <file>      write this config.json instead of skills/floatline/config.json
//   --out <file>         write the manifest here instead of deployments/bsc-mainnet.json
//   --replace            allow replacing contract addresses that are already set
//   --dry-run            check everything and print the changes, write nothing
//
// Environment:
//   BSC_RPC_URL          optional but recommended on deploy day, required with --tx. When set,
//                        the deploy transaction is looked up on that chain, and the Safe is read
//                        from the vault's admin() instead of being taken from the constructor
//                        arguments.
//
// It never signs or sends a transaction and holds no key.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { createPublicClient, http, getAddress, isAddress, encodeAbiParameters, decodeAbiParameters } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, '..', '..');
const MAINNET = 56;
const ZERO = '0x0000000000000000000000000000000000000000';
// The contracts Deploy.s.sol creates: one JobVault, nothing else.
const NAMES = ['JobVault'];

const VIEWS = [
  { type: 'function', name: 'admin', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'asset', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'registry', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
];

class Refusal extends Error {}
const refuse = (message) => {
  throw new Refusal(message);
};
const warnings = [];
const warn = (message) => warnings.push(message);
const rel = (p) => relative(process.cwd(), p) || p;
const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// The help text is the comment at the top of this file.
function usage() {
  const lines = readFileSync(fileURLToPath(import.meta.url), 'utf8').split(/\r?\n/);
  const end = lines.findIndex((line) => !line.startsWith('//'));
  return lines
    .slice(0, end)
    .map((line) => line.replace(/^\/\/ ?/, ''))
    .join('\n');
}

function parseCli() {
  const { values } = parseArgs({
    options: {
      broadcast: { type: 'string' },
      tx: { type: 'string' },
      'deploy-commit': { type: 'string' },
      merchant: { type: 'string' },
      'api-url': { type: 'string' },
      website: { type: 'string' },
      'allow-chain': { type: 'boolean', default: false },
      config: { type: 'string' },
      out: { type: 'string' },
      replace: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help) {
    console.log(usage());
    process.exit(0);
  }
  if (!values.broadcast && !values.tx) refuse('--broadcast <path to run-latest.json> or --tx <deploy transaction hash> is required. See --help.');
  if (values.broadcast && values.tx) refuse('Pass --broadcast or --tx, not both.');
  if (values.tx && !/^0x[0-9a-fA-F]{64}$/.test(values.tx)) refuse(`--tx must be a transaction hash, 0x and 64 hex characters (got ${values.tx})`);
  if (values['deploy-commit'] && !values.tx) refuse('--deploy-commit goes with --tx; a broadcast file records its own commit.');
  if (values['deploy-commit'] && !/^[0-9a-f]{7,40}$/.test(values['deploy-commit'])) refuse(`--deploy-commit must be a git commit hash (got ${values['deploy-commit']})`);
  return values;
}

function checkUrl(flag, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    refuse(`${flag} must be a full URL, like https://example.org`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // Browsers block an http API called from an https page, so production URLs must be https.
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) refuse(`${flag} must be an https URL (got ${value})`);
  if (url.search || url.hash) refuse(`${flag} must be a base URL with no query or fragment (got ${value})`);
  return value.replace(/\/+$/, '');
}

function checkWallet(flag, value) {
  if (!isAddress(value, { strict: false }) || value.toLowerCase() === ZERO) refuse(`${flag} must be a 0x wallet address (got ${value})`);
  return getAddress(value);
}

const toNumber = (hexOrNumber) => Number(BigInt(hexOrNumber));

/// The JobVault CREATE transaction and its receipt, checked against each other.
function readBroadcast(path, allowChain) {
  if (/[\\/]dry-run[\\/]/.test(path)) refuse('That is a dry-run file. Use the run-latest.json written by the run with --broadcast.');
  if (!existsSync(path)) refuse(`No broadcast file at ${path}`);
  let file;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    refuse(`${path} is not valid JSON: ${err.message}`);
  }
  const chainId = Number(file.chain);
  if (!Number.isInteger(chainId) || chainId <= 0) refuse(`${path} has no chain id. Is it a forge broadcast file?`);
  if (chainId !== MAINNET && !allowChain) {
    refuse(`This broadcast is from chain ${chainId}, not BSC mainnet (56). Pass --allow-chain only for a rehearsal, with --config and --out pointing at scratch copies.`);
  }
  if (Array.isArray(file.pending) && file.pending.length) {
    refuse(`The broadcast still has ${file.pending.length} pending transaction(s). Finish it with forge script ... --resume first.`);
  }
  const receipts = Array.isArray(file.receipts) ? file.receipts : [];
  if (!receipts.length) refuse('The broadcast has no receipts, so nothing was sent. Was --broadcast left off?');

  // Anything else created in the same run is not part of this deployment, so the file is not
  // the output of the current Deploy.s.sol.
  const others = (file.transactions || []).filter((t) => /^CREATE2?$/.test(t.transactionType) && !NAMES.includes(t.contractName));
  if (others.length) {
    const what = others.map((t) => t.contractName ?? t.contractAddress).join(', ');
    const old = others.some((t) => t.contractName === 'FloatPool') ? ' FloatPool belongs to the retired two-contract design; deploy with the current script/Deploy.s.sol.' : '';
    refuse(`The broadcast also creates ${what}. Deploy.s.sol creates one JobVault and nothing else.${old}`);
  }

  const deployed = {};
  for (const name of NAMES) {
    const creates = (file.transactions || []).filter((t) => t.contractName === name && /^CREATE2?$/.test(t.transactionType));
    if (creates.length !== 1) refuse(`Expected one ${name} deployment in the broadcast, found ${creates.length}.`);
    const tx = creates[0];
    const receipt = receipts.find((r) => sameAddress(r.transactionHash, tx.hash));
    if (!receipt) refuse(`No receipt for the ${name} deployment (${tx.hash}). Finish the broadcast with --resume first.`);
    if (toNumber(receipt.status) !== 1) refuse(`The ${name} deployment ${tx.hash} reverted.`);
    if (!sameAddress(receipt.contractAddress, tx.contractAddress)) refuse(`The ${name} receipt created ${receipt.contractAddress}, not ${tx.contractAddress}.`);
    const txChain = tx.transaction?.chainId;
    if (txChain !== undefined && toNumber(txChain) !== chainId) refuse(`The ${name} transaction was signed for chain ${toNumber(txChain)}, not ${chainId}.`);
    const args = tx.arguments || [];
    if (args.length !== 3 || !args.every((a) => isAddress(a, { strict: false }))) refuse(`The ${name} deployment does not have the three address arguments (asset, registry, admin).`);
    deployed[name] = {
      address: getAddress(tx.contractAddress),
      deployTx: tx.hash,
      block: toNumber(receipt.blockNumber),
      deployer: getAddress(tx.transaction?.from ?? receipt.from),
      args: { asset: getAddress(args[0]), registry: getAddress(args[1]), safe: getAddress(args[2]) },
      // Creation code plus constructor arguments; older forge versions call it "data".
      input: tx.transaction?.input ?? tx.transaction?.data ?? null,
    };
  }

  return { chainId, deployed, commit: typeof file.commit === 'string' ? file.commit : null, timestamp: file.timestamp ?? null };
}

/// The JobVault CREATE transaction read from the chain, for a deploy sent from a browser wallet.
/// It has the same shape as readBroadcast's result. The creation code is compared with the build
/// later (compilerInfo), and checkOnChain reads the vault's asset, registry and admin back.
async function readDeployTx(rpcUrl, hash, allowChain) {
  if (!rpcUrl) refuse('--tx reads the deploy transaction from the chain: put the RPC URL in BSC_RPC_URL.');
  const { client, host } = rpcClient(rpcUrl);
  const chainId = await client.getChainId();
  if (chainId !== MAINNET && !allowChain) {
    refuse(`BSC_RPC_URL (${host}) is chain ${chainId}, not BSC mainnet (56). Pass --allow-chain only for a rehearsal, with --config and --out pointing at scratch copies.`);
  }
  const lookup = (what, get, notFound) =>
    get().catch((err) => {
      if (err?.name === notFound) return null;
      refuse(`${host} could not look up the ${what} of ${hash}: ${err?.details ?? err?.shortMessage ?? err?.message}. Use the keyed RPC.`);
    });
  const tx = await lookup('transaction', () => client.getTransaction({ hash }), 'TransactionNotFoundError');
  if (!tx) refuse(`Transaction ${hash} is not on the chain at ${host}.`);
  if (tx.to) refuse(`Transaction ${hash} is a call to ${tx.to}, not a contract deployment.`);
  if (tx.chainId !== undefined && Number(tx.chainId) !== chainId) refuse(`Transaction ${hash} was signed for chain ${tx.chainId}, not ${chainId}.`);
  const receipt = await lookup('receipt', () => client.getTransactionReceipt({ hash }), 'TransactionReceiptNotFoundError');
  if (!receipt) refuse(`Transaction ${hash} has no receipt on ${host} yet. Wait for it to confirm.`);
  if (receipt.status !== 'success') refuse(`The deployment ${hash} reverted.`);
  if (!receipt.contractAddress) refuse(`Transaction ${hash} created no contract.`);
  // The constructor arguments are the last three words of the creation input.
  const input = tx.input;
  if (typeof input !== 'string' || input.length < 2 + 3 * 64) refuse(`Transaction ${hash} is too short to be a JobVault deployment.`);
  let asset, registry, safe;
  try {
    [asset, registry, safe] = decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], `0x${input.slice(-3 * 64)}`);
  } catch {
    refuse(`Transaction ${hash} does not end in the three address arguments (asset, registry, admin).`);
  }
  return {
    chainId,
    deployed: {
      JobVault: {
        address: getAddress(receipt.contractAddress),
        deployTx: hash,
        block: Number(receipt.blockNumber),
        deployer: getAddress(tx.from),
        args: { asset: getAddress(asset), registry: getAddress(registry), safe: getAddress(safe) },
        input,
      },
    },
    commit: null,
    timestamp: null,
  };
}

function rpcClient(rpcUrl) {
  let host;
  try {
    host = new URL(rpcUrl).host; // never the full URL: a keyed endpoint carries its key in it
  } catch {
    refuse('BSC_RPC_URL is not a URL.');
  }
  return { host, client: createPublicClient({ transport: http(rpcUrl, { timeout: 30_000, retryCount: 2 }) }) };
}

/// When BSC_RPC_URL is set: the deployment must really be on that chain, and the Safe is read
/// from the vault. A fork rehearsal's file is refused against the real chain here.
async function checkOnChain(rpcUrl, run, explicitPaths) {
  const { client, host } = rpcClient(rpcUrl);
  const rpcChain = await client.getChainId();
  if (rpcChain !== run.chainId) refuse(`BSC_RPC_URL (${host}) is chain ${rpcChain}, but the broadcast is from chain ${run.chainId}.`);

  const clientVersion = await client.request({ method: 'web3_clientVersion' }).catch(() => '');
  if (/anvil|hardhat|ganache/i.test(String(clientVersion)) && !explicitPaths) {
    refuse(`BSC_RPC_URL (${host}) is a local test node (${clientVersion}). A rehearsal must write scratch copies: pass --config and --out.`);
  }

  for (const name of NAMES) {
    const d = run.deployed[name];
    // Only "no such receipt" means the transaction is missing. Any other error is the node's:
    // some public nodes answer a lookup outside their recent window with an error instead.
    const receipt = await client.getTransactionReceipt({ hash: d.deployTx }).catch((err) => {
      if (err?.name === 'TransactionReceiptNotFoundError') return null;
      refuse(`${host} could not look up ${name}'s deploy transaction ${d.deployTx}: ${err?.details ?? err?.shortMessage ?? err?.message}. Use the keyed RPC.`);
    });
    if (!receipt) {
      refuse(`${name}'s deploy transaction ${d.deployTx} is not on the chain at ${host}. If this broadcast came from a fork rehearsal, point BSC_RPC_URL at the fork, or use the real broadcast file.`);
    }
    if (receipt.status !== 'success') refuse(`${name}'s deploy transaction ${d.deployTx} reverted on ${host}.`);
    if (!sameAddress(receipt.contractAddress, d.address)) refuse(`${name}'s deploy transaction created ${receipt.contractAddress} on ${host}, not ${d.address}.`);
    if (Number(receipt.blockNumber) !== d.block) refuse(`${name} was mined in block ${receipt.blockNumber} on ${host}, not ${d.block} as the broadcast says.`);
  }

  const read = (name, functionName) => client.readContract({ address: run.deployed[name].address, abi: VIEWS, functionName });
  const [vaultAdmin, vaultAsset, vaultRegistry] = await Promise.all([read('JobVault', 'admin'), read('JobVault', 'asset'), read('JobVault', 'registry')]);
  const { args } = run.deployed.JobVault;
  if (vaultAdmin !== args.safe) warn(`admin() is ${vaultAdmin}, not the ${args.safe} the vault was deployed with. An admin transfer has completed since.`);
  for (const [label, got, want] of [
    ['JobVault asset()', vaultAsset, args.asset],
    ['JobVault registry()', vaultRegistry, args.registry],
  ]) {
    if (got !== want) refuse(`${label} is ${got}, not ${want}.`);
  }
  const safeCode = await client.getCode({ address: vaultAdmin });
  if (!safeCode || safeCode === '0x') refuse(`The admin ${vaultAdmin} has no code on ${host}. The admin must be the Safe, never a plain wallet.`);

  const head = await client.getBlockNumber();
  const block = await client.getBlock({ blockNumber: BigInt(run.deployed.JobVault.block) });
  return {
    host,
    safe: vaultAdmin,
    safeSource: `JobVault admin(), read at block ${head}`,
    deployedAt: new Date(Number(block.timestamp) * 1000).toISOString(),
  };
}

/// Compiler settings from the forge artifact, used only when the artifact's creation code is
/// exactly what was deployed (the metadata hash inside it pins sources and settings). Otherwise
/// they come from foundry.toml with a warning, and verification needs a rebuild at the deployed
/// commit.
function compilerInfo(run) {
  const toml = readFileSync(resolve(REPO, 'contracts', 'foundry.toml'), 'utf8');
  const tomlValue = (key) => toml.match(new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\r\\n#]+?)"?\\s*(?:#.*)?$`, 'm'))?.[1] ?? null;
  const contracts = {};
  let compiler = null;
  for (const name of NAMES) {
    const d = run.deployed[name];
    const encodedArgs = encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'address' }],
      [d.args.asset, d.args.registry, d.args.safe],
    );
    const artifactPath = resolve(REPO, 'contracts', 'out', `${name}.sol`, `${name}.json`);
    let matches = false;
    if (existsSync(artifactPath) && d.input) {
      const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
      const creation = String(artifact.bytecode?.object ?? '').toLowerCase();
      const input = d.input.toLowerCase();
      matches = creation.length > 2 && input === creation + encodedArgs.slice(2).toLowerCase();
      if (matches && !compiler) {
        const m = artifact.metadata;
        compiler = {
          solc: m.compiler.version,
          optimizer: Boolean(m.settings.optimizer?.enabled),
          optimizerRuns: m.settings.optimizer?.runs ?? null,
          evmVersion: m.settings.evmVersion ?? null,
          viaIR: Boolean(m.settings.viaIR),
          source: 'forge artifact metadata, whose creation code matches the deployed transactions byte for byte',
        };
      }
    }
    if (!matches) warn(`contracts/out/${name}.sol/${name}.json is missing or does not match the deployed creation code. Run forge build at the deployed commit, then apply again.`);
    contracts[name] = { encodedArgs, matches };
  }
  if (!compiler || !NAMES.every((n) => contracts[n].matches)) {
    compiler = {
      solc: tomlValue('solc_version'),
      optimizer: tomlValue('optimizer') === 'true',
      optimizerRuns: tomlValue('optimizer_runs') === null ? null : Number(tomlValue('optimizer_runs')),
      evmVersion: tomlValue('evm_version'),
      viaIR: tomlValue('via_ir') === 'true',
      source: 'contracts/foundry.toml; the build artifacts did not match the deployed creation code',
    };
  }
  return { compiler, contracts };
}

// Everything that decides the deployed bytecode.
const CONTRACT_PATHS = ['contracts/src', 'contracts/script', 'contracts/foundry.toml', 'contracts/lib'];

function gitInfo(broadcastCommit) {
  const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let commit = null;
  let contractsClean = null;
  try {
    commit = git('rev-parse', 'HEAD');
    contractsClean = git('status', '--porcelain', '--', ...CONTRACT_PATHS) === '';
  } catch {
    warn('git is not available here, so the manifest has no commit.');
  }
  // A later commit is fine as long as nothing under contracts/ changed since the deploy.
  if (commit && broadcastCommit && !commit.startsWith(broadcastCommit)) {
    let sameContracts = false;
    try {
      git('diff', '--quiet', broadcastCommit, 'HEAD', '--', ...CONTRACT_PATHS);
      sameContracts = true;
    } catch {
      // git diff --quiet exits 1 on a difference, and fails on a commit it does not know
    }
    if (!sameContracts) {
      warn(`forge recorded commit ${broadcastCommit} for the deploy, and contracts/ has changed between it and HEAD (${commit.slice(0, 7)}). Check out ${broadcastCommit} and apply again.`);
    }
  }
  if (contractsClean === false) warn('contracts/ has uncommitted changes, so the commit in the manifest does not reproduce the deployed code exactly.');
  return { commit, deployCommit: broadcastCommit, contractsClean };
}

/// Where every value in a JSON text starts and ends, by dotted path. Editing those spans in place
/// keeps the file's indentation, key order and line endings exactly as they were.
function jsonValueSpans(text) {
  const spans = new Map();
  let i = 0;
  const fail = (what) => refuse(`config.json is not plain JSON near character ${i}: ${what}`);
  const space = () => {
    while (i < text.length && ' \t\r\n'.includes(text[i])) i++;
  };
  const expect = (ch) => {
    space();
    if (text[i] !== ch) fail(`expected ${ch}`);
    i++;
  };
  const string = () => {
    const start = i;
    if (text[i] !== '"') fail('expected a string');
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail('unterminated string');
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const value = (path) => {
    space();
    const start = i;
    if (text[i] === '{') {
      i++;
      space();
      if (text[i] === '}') i++;
      else {
        for (;;) {
          space();
          const key = string();
          expect(':');
          value([...path, key]);
          space();
          if (text[i] === ',') {
            i++;
            continue;
          }
          expect('}');
          break;
        }
      }
    } else if (text[i] === '[') {
      i++;
      space();
      if (text[i] === ']') i++;
      else {
        for (let n = 0; ; n++) {
          value([...path, String(n)]);
          space();
          if (text[i] === ',') {
            i++;
            continue;
          }
          expect(']');
          break;
        }
      }
    } else if (text[i] === '"') string();
    else {
      while (i < text.length && /[-+.0-9a-zA-Z]/.test(text[i])) i++;
      if (i === start) fail('expected a value');
    }
    spans.set(path.join('.'), { start, end: i });
  };
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  value([]);
  space();
  if (i !== text.length) fail('trailing content');
  return spans;
}

/// Sets the given dotted paths to new values in the JSON text without touching anything else,
/// then proves it: the result must parse to the original object with only those values changed.
function editJson(text, changes) {
  const spans = jsonValueSpans(text);
  const expected = JSON.parse(text.replace(/^﻿/, ''));
  const edits = [];
  for (const [path, next] of Object.entries(changes)) {
    const span = spans.get(path);
    if (!span) refuse(`config.json has no "${path}" field. Add it by hand first, so this script never reshapes the file.`);
    const keys = path.split('.');
    const parent = keys.slice(0, -1).reduce((o, k) => o[k], expected);
    parent[keys.at(-1)] = next;
    edits.push({ ...span, text: JSON.stringify(next) });
  }
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  if (!isDeepStrictEqual(JSON.parse(out.replace(/^﻿/, '')), expected)) refuse('Internal check failed: editing config.json would change more than the intended fields.');
  return out;
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

async function main() {
  const args = parseCli();
  const broadcastPath = args.broadcast ? resolve(args.broadcast) : null;
  const run = broadcastPath ? readBroadcast(broadcastPath, args['allow-chain']) : await readDeployTx(process.env.BSC_RPC_URL?.trim(), args.tx, args['allow-chain']);
  if (args['deploy-commit']) run.commit = args['deploy-commit'];
  const { chainId, deployed } = run;
  const vault = deployed.JobVault;

  const cfgPath = resolve(args.config ?? resolve(REPO, 'skills', 'floatline', 'config.json'));
  const outPath = resolve(args.out ?? resolve(REPO, 'deployments', chainId === MAINNET ? 'bsc-mainnet.json' : `chain-${chainId}.json`));
  if (!existsSync(cfgPath)) refuse(`No config at ${cfgPath}`);
  const cfgText = readFileSync(cfgPath, 'utf8');
  const cfg = JSON.parse(cfgText.replace(/^﻿/, ''));

  // The config describes one chain. Addresses from another chain must not land in it.
  if (Number(cfg.chainId) !== chainId) {
    refuse(`${rel(cfgPath)} is for chain ${cfg.chainId}, but the ${broadcastPath ? 'broadcast is from' : 'deployment is on'} chain ${chainId}. For a rehearsal, pass --config with a copy whose chainId is ${chainId}.`);
  }
  if (!sameAddress(cfg.usdt, vault.args.asset)) refuse(`The contracts were deployed with asset ${vault.args.asset}, but config.json says USDT is ${cfg.usdt}.`);
  if (!sameAddress(cfg.registry, vault.args.registry)) refuse(`The contracts were deployed with registry ${vault.args.registry}, but config.json says ${cfg.registry}.`);

  // A second deployment resets every holder's history, so replacing a live address is never silent.
  const current = cfg.jobVault;
  if (current && !sameAddress(current, ZERO) && !sameAddress(current, vault.address) && !args.replace) {
    refuse(`config.json already has jobVault ${current}. Replacing a live deployment is a stop rule in docs/MAINNET.md; pass --replace only if nobody outside the team has used it.`);
  }
  // Left from the two-contract design. Nothing reads it now; this script never writes it.
  if (cfg.floatPool !== undefined && !sameAddress(String(cfg.floatPool), ZERO)) {
    warn(`config.json still has floatPool ${cfg.floatPool} from the retired two-contract design. Nothing reads it; remove it by hand.`);
  }
  if (existsSync(outPath)) {
    const previous = JSON.parse(readFileSync(outPath, 'utf8'));
    const prevVault = previous?.contracts?.JobVault?.address;
    if (prevVault && !sameAddress(prevVault, vault.address) && !args.replace) {
      refuse(`${rel(outPath)} already records JobVault ${prevVault}. Pass --replace only if that deployment was never used.`);
    }
  }

  const changes = {
    jobVault: vault.address,
    deploymentBlock: vault.block,
  };
  if (args.merchant) changes['merchant.address'] = checkWallet('--merchant', args.merchant);
  if (args['api-url']) {
    const api = checkUrl('--api-url', args['api-url']);
    changes.apiUrl = api;
    changes['merchant.baseUrl'] = api;
  }
  if (args.website) changes.website = checkUrl('--website', args.website);

  let onChain = null;
  const rpcUrl = process.env.BSC_RPC_URL;
  if (rpcUrl) onChain = await checkOnChain(rpcUrl, run, Boolean(args.config && args.out));
  else warn('BSC_RPC_URL is not set: the deploy transaction was not looked up on chain, and the Safe is taken from the constructor argument.');

  const { compiler, contracts } = compilerInfo(run);
  // A broadcast names the contract it created; a bare transaction does not. Its creation code must
  // therefore be this build's JobVault, byte for byte, before its address is written anywhere.
  if (!broadcastPath && !contracts.JobVault.matches) {
    refuse(`The creation code of ${args.tx} is not this build's JobVault. Run forge build at the commit it was deployed from (contracts/ unchanged), then apply again.`);
  }
  const git = gitInfo(run.commit);
  const safe = onChain?.safe ?? vault.args.safe;
  const explorer = String(cfg.explorer || (chainId === MAINNET ? 'https://bscscan.com' : '')).replace(/\/+$/, '');
  const link = (kind, value, suffix = '') => (explorer ? `${explorer}/${kind}/${value}${suffix}` : null);

  const contractEntry = (name) => {
    const d = deployed[name];
    return {
      address: d.address,
      deployTx: d.deployTx,
      block: d.block,
      constructorArgs: { asset: d.args.asset, registry: d.args.registry, admin: d.args.safe },
      encodedConstructorArgs: contracts[name].encodedArgs,
      creationCodeMatchesBuild: contracts[name].matches,
    };
  };
  const manifest = {
    network: chainId === MAINNET ? 'BSC mainnet' : `chain ${chainId} (rehearsal)`,
    chainId,
    contracts: { JobVault: contractEntry('JobVault') },
    deploymentBlock: changes.deploymentBlock,
    deployedAt: onChain?.deployedAt ?? (run.timestamp ? new Date(Number(run.timestamp)).toISOString() : null),
    deployer: vault.deployer,
    safe,
    safeSource: onChain?.safeSource ?? 'constructor argument (BSC_RPC_URL was not set)',
    asset: vault.args.asset,
    registry: vault.args.registry,
    compiler,
    git,
    bscscan: {
      JobVault: link('address', vault.address, '#code'),
      JobVaultDeployTx: link('tx', vault.deployTx),
      deployer: link('address', vault.deployer),
      safe: link('address', safe),
    },
    safeApp: chainId === MAINNET ? `https://app.safe.global/home?safe=bnb:${safe}` : null,
  };

  const nextCfg = editJson(cfgText, changes);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  console.log(broadcastPath ? `Broadcast ${rel(broadcastPath)}: chain ${chainId}` : `Deploy transaction ${vault.deployTx}: chain ${chainId}`);
  console.log(`  JobVault   ${vault.address}  block ${vault.block}  tx ${vault.deployTx}`);
  console.log(`  deployer   ${vault.deployer}`);
  console.log(`  Safe       ${safe}  from ${manifest.safeSource}`);
  console.log(`  compiler   solc ${compiler.solc}, optimizer ${compiler.optimizer ? `${compiler.optimizerRuns} runs` : 'off'}, evm ${compiler.evmVersion}`);
  if (onChain) console.log(`  checked on ${onChain.host}: the deploy transaction, admin, asset and registry`);
  console.log(`\n${rel(cfgPath)}:`);
  for (const [path, next] of Object.entries(changes)) {
    const before = path.split('.').reduce((o, k) => o?.[k], cfg);
    console.log(`  ${path.padEnd(16)} ${JSON.stringify(before)} -> ${JSON.stringify(next)}`);
  }
  console.log(`${rel(outPath)}: ${existsSync(outPath) ? 'replaced' : 'new'}`);
  for (const w of warnings) console.log(`\nWarning: ${w}`);

  if (args['dry-run']) {
    console.log('\nDry run: nothing written.');
    return;
  }
  writeAtomic(outPath, manifestText);
  writeAtomic(cfgPath, nextCfg);
  console.log('\nWritten. Next, write the two Safe transactions (setMaxJobPayment, then setPaused(false)):');
  console.log(`  npm run safe:batches -- --safe ${safe} --vault ${vault.address}`);
}

main().catch((err) => {
  console.error(err instanceof Refusal ? `Refused: ${err.message}` : `Failed: ${err?.shortMessage ?? err?.message ?? err}`);
  process.exit(1);
});
