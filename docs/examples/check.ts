// Checks read-credit.ts against the real FloatPool on a local anvil chain (mock registry and
// mock USDT). Needs `forge build` in contracts/ and anvil on PATH or in ~/.foundry/bin.
//
//   npm install && npm run check        # anvil on port 8555 unless ANVIL_PORT is set
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, getAddress, http, parseUnits, type Abi, type Address, type Hex } from 'viem';
import { readCredit, meetsExampleBar } from './read-credit.ts';

const OUT = resolve(import.meta.dirname, '..', '..', 'contracts', 'out');
const PORT = Number(process.env.ANVIL_PORT || 8555);
const RPC = `http://127.0.0.1:${PORT}`;
const chain = { id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } as const;
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = createWalletClient({ chain, transport: http(RPC) });
const u = (s: string) => parseUnits(s, 18);

type C = { address: Address; abi: Abi };
function artifact(file: string, name: string) {
  const path = join(OUT, file, `${name}.json`);
  if (!existsSync(path)) throw new Error(`missing ${path}; run "forge build" in contracts/ first`);
  const a = JSON.parse(readFileSync(path, 'utf8'));
  return { abi: a.abi as Abi, bytecode: a.bytecode.object as Hex };
}
async function mined(hash: Hex) {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
  return r;
}
async function deploy(file: string, name: string, args: unknown[], from: Address): Promise<C> {
  const { abi, bytecode } = artifact(file, name);
  const r = await mined(await wallet.deployContract({ abi, bytecode, args, account: from, chain }));
  return { address: getAddress(r.contractAddress!), abi };
}
async function write(c: C, functionName: string, args: unknown[], from: Address) {
  await mined(await wallet.writeContract({ address: c.address, abi: c.abi, functionName, args, account: from, chain }));
}

const anvilBin = process.env.ANVIL || (() => {
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  return existsSync(local) ? local : 'anvil';
})();
const anvil = spawn(anvilBin, ['--port', String(PORT), '--silent'], { stdio: 'ignore' });

try {
  for (let i = 0; ; i++) {
    try { await pub.getBlockNumber(); break; } catch { if (i > 100) throw new Error('anvil did not start'); await new Promise((r) => setTimeout(r, 100)); }
  }
  const [safe, op, cust, cust2, nobody] = (await wallet.getAddresses()) as Address[];

  const usdt = await deploy('MockUSDT.sol', 'MockUSDT', [], safe);
  const registry = await deploy('MockRegistry.sol', 'MockRegistry', [], safe);
  await write(registry, 'setHandle', [op, 'alice'], safe);
  await write(registry, 'setHandle', [cust, 'carol'], safe);
  await write(registry, 'setHandle', [cust2, 'dave'], safe);
  const vault = await deploy('JobVault.sol', 'JobVault', [usdt.address, registry.address, safe], safe);
  const pool = await deploy('FloatPool.sol', 'FloatPool', [usdt.address, registry.address, safe], safe);
  await write(vault, 'wireFloatPool', [pool.address], safe);
  await write(pool, 'wireJobVault', [vault.address], safe);
  await write(pool, 'setCaps', [u('100'), u('2')], safe);
  await write(vault, 'setMaxJobPayment', [u('5')], safe);
  await write(pool, 'grantAdvanceEligibleCustomer', [cust], safe);
  await write(pool, 'grantAdvanceEligibleCustomer', [cust2], safe);
  await write(pool, 'setPaused', [false], safe);
  await write(usdt, 'mint', [safe, u('100')], safe);
  await write(usdt, 'approve', [pool.address, u('100')], safe);
  await write(pool, 'deposit', [u('100'), safe], safe);
  await write(vault, 'setPaused', [false], safe);

  let salt = 0n;
  async function fundedJob(customer: Address): Promise<Hex> {
    const deadline = (await pub.getBlock()).timestamp + 86400n;
    const args = [`0x${(++salt).toString(16).padStart(64, '0')}`, customer, op, u('3'), u('3'), `0x${'11'.repeat(32)}`, deadline];
    const { result } = await pub.simulateContract({ address: vault.address, abi: vault.abi, functionName: 'createJob', args, account: op });
    await write(vault, 'createJob', args, op);
    await write(usdt, 'mint', [customer, u('3')], safe);
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'fund', [result], customer);
    await write(pool, 'requestAdvance', [result], op);
    return result as Hex;
  }

  // A wallet with no Agent ID.
  const none = await readCredit(pub, pool.address, nobody);
  assert.equal(none.agentId, 0n);
  assert.equal(meetsExampleBar(none, 1), false);

  // A new holder.
  const fresh = await readCredit(pub, pool.address, op);
  assert.equal(fresh.ratePercent, 50);
  assert.equal(fresh.limitUsdt, '1.8');
  assert.equal(meetsExampleBar(fresh, 1), false);

  // One accepted job: +5 points, +0.5 USDT.
  const job = await fundedJob(cust);
  await write(vault, 'startWork', [job], op);
  await write(vault, 'submitDelivery', [job, `0x${'22'.repeat(32)}`], op);
  await write(vault, 'acceptDelivery', [job], cust);
  const good = await readCredit(pub, pool.address, op);
  assert.equal(good.ratePercent, 55);
  assert.equal(good.limitUsdt, '2.3');
  assert.equal(good.headroomUsdt, '2.3');
  assert.equal(good.creditedRepayments, 1);
  assert.equal(good.allRepayments, 1);
  assert.equal(meetsExampleBar(good, 1), true);

  // The operator refunds a job after drawing: the advance is written off.
  const lost = await fundedJob(cust2);
  await write(vault, 'refund', [lost], op);
  const bad = await readCredit(pub, pool.address, op);
  assert.equal(bad.ratePercent, 40);
  assert.equal(bad.writeOffs, 1);
  assert.equal(bad.lostUsdt, '1.65');
  assert.equal(bad.headroomUsdt, '0.65');
  assert.equal(meetsExampleBar(bad, 1), false);
  const daveSide = await readCredit(pub, pool.address, cust2);
  assert.equal(daveSide.customerSideWriteOffs, 1);

  console.log('read-credit.ts: all checks passed');
  console.log({ none, fresh, good, bad });
} finally {
  anvil.kill();
}
