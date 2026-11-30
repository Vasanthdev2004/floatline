// Checks read-credit.ts against the real JobVault on a local anvil chain (mock registry and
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
const NO_NOTE = `0x${'00'.repeat(32)}` as Hex;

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
async function read<T>(c: C, functionName: string, args: unknown[]): Promise<T> {
  return (await pub.readContract({ address: c.address, abi: c.abi, functionName, args })) as T;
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
  const [safe, op, op2, cust, cust2, nobody] = (await wallet.getAddresses()) as Address[];

  const usdt = await deploy('MockUSDT.sol', 'MockUSDT', [], safe);
  const registry = await deploy('MockRegistry.sol', 'MockRegistry', [], safe);
  await write(registry, 'setHandle', [op, 'alice'], safe);
  await write(registry, 'setHandle', [op2, 'bob'], safe);
  await write(registry, 'setHandle', [cust, 'carol'], safe);
  await write(registry, 'setHandle', [cust2, 'dave'], safe);

  // One contract. It deploys paused with the Safe as admin; the Safe then sends the two
  // transactions of the launch runbook: set the job cap, then unpause.
  const vault = await deploy('JobVault.sol', 'JobVault', [usdt.address, registry.address, safe], safe);
  await write(vault, 'setMaxJobPayment', [u('5')], safe);
  await write(vault, 'setPaused', [false], safe);

  let salt = 0n;
  // The operator creates a 3.00 job with a 3.00 budget; the customer approves exactly 3.00 and
  // funds it, so its allowance is 0 afterwards.
  async function fundedJob(operator: Address, customer: Address): Promise<Hex> {
    const deadline = (await pub.getBlock()).timestamp + 86400n;
    const args = [`0x${(++salt).toString(16).padStart(64, '0')}`, customer, operator, u('3'), u('3'), `0x${'11'.repeat(32)}`, deadline];
    const { result } = await pub.simulateContract({ address: vault.address, abi: vault.abi, functionName: 'createJob', args, account: operator });
    await write(vault, 'createJob', args, operator);
    await write(usdt, 'mint', [customer, u('3')], safe);
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'fund', [result], customer);
    assert.equal(await read<bigint>(usdt, 'allowance', [customer, vault.address]), 0n);
    return result as Hex;
  }
  // The operator asks for `ask`; the customer releases `amount` of it in its own transaction.
  async function askAndRelease(job: Hex, operator: Address, customer: Address, ask: string, amount: string) {
    const { result: askNo } = await pub.simulateContract({ address: vault.address, abi: vault.abi, functionName: 'requestAdvance', args: [job, u(ask), NO_NOTE], account: operator });
    await write(vault, 'requestAdvance', [job, u(ask), NO_NOTE], operator);
    await write(vault, 'releaseAdvance', [job, askNo, u(amount), NO_NOTE], customer);
  }
  const cap = async (job: Hex) => (await read<{ cap: bigint }>(vault, 'releasable', [job])).cap;

  // A wallet with no Agent ID.
  const none = await readCredit(pub, vault.address, nobody);
  assert.equal(none.agentId, 0n);
  assert.equal(meetsExampleBar(none, 1), false);

  // A new holder.
  const fresh = await readCredit(pub, vault.address, op);
  assert.equal(fresh.ratePercent, 50);
  assert.equal(fresh.limitUsdt, '1.8');
  assert.equal(fresh.headroomUsdt, '1.8');
  assert.equal(meetsExampleBar(fresh, 1), false);

  // carol releases the whole cap, min(3.00 x 50%, 1.80, 3.00) = 1.50, then accepts the
  // delivery: the settlement is credited, +5 points and +0.50 USDT.
  const job = await fundedJob(op, cust);
  assert.equal(await cap(job), u('1.5'));
  await askAndRelease(job, op, cust, '1.5', '1.5');
  const during = await readCredit(pub, vault.address, op);
  assert.equal(during.outstandingUsdt, '1.5');
  assert.equal(during.headroomUsdt, '0.3');
  await write(vault, 'startWork', [job], op);
  await write(vault, 'submitDelivery', [job, `0x${'22'.repeat(32)}`], op);
  await write(vault, 'acceptDelivery', [job], cust);
  assert.equal(await read<bigint>(usdt, 'balanceOf', [op]), u('3')); // 1.50 early + 1.50 at settlement
  const good = await readCredit(pub, vault.address, op);
  assert.equal(good.ratePercent, 55);
  assert.equal(good.limitUsdt, '2.3');
  assert.equal(good.headroomUsdt, '2.3');
  assert.equal(good.outstandingUsdt, '0');
  assert.equal(good.creditedRepayments, 1);
  assert.equal(good.allRepayments, 1);
  assert.equal(good.writeOffs, 0);
  assert.equal(meetsExampleBar(good, 1), true);

  // dave releases the new cap, min(3.00 x 55%, 2.30, 3.00) = 1.65, and the operator refunds
  // the job: dave gets back the 1.35 still in escrow, and the 1.65 is written off. It is at
  // least 1 USDT, so it is also a penalty: -15 points.
  const lost = await fundedJob(op, cust2);
  assert.equal(await cap(lost), u('1.65'));
  await askAndRelease(lost, op, cust2, '1.65', '1.65');
  await write(vault, 'refund', [lost], op);
  assert.equal(await read<bigint>(usdt, 'balanceOf', [cust2]), u('1.35'));
  const bad = await readCredit(pub, vault.address, op);
  assert.equal(bad.ratePercent, 40);
  assert.equal(bad.writeOffs, 1);
  assert.equal(bad.lostUsdt, '1.65');
  assert.equal(bad.headroomUsdt, '0.65');
  assert.equal(meetsExampleBar(bad, 1), false);
  const daveSide = await readCredit(pub, vault.address, cust2);
  assert.equal(daveSide.customerSideWriteOffs, 1);

  // bob asks for 1.50 and carol releases only 0.60 (at least 25% of the ask). bob refunds:
  // a write-off under 1 USDT is not a penalty, so the rate stays at 50%, but it still counts
  // as a write-off, comes off the headroom for good, and fails the example's bar.
  const small = await fundedJob(op2, cust);
  await askAndRelease(small, op2, cust, '1.5', '0.6');
  await write(vault, 'refund', [small], op2);
  const smallLoss = await readCredit(pub, vault.address, op2);
  assert.equal(smallLoss.ratePercent, 50);
  assert.equal(smallLoss.writeOffs, 1);
  assert.equal(smallLoss.lostUsdt, '0.6');
  assert.equal(smallLoss.headroomUsdt, '1.2');
  assert.equal(meetsExampleBar(smallLoss, 0), false);

  console.log('read-credit.ts: all checks passed');
  console.log({ none, fresh, good, bad, smallLoss });
} finally {
  anvil.kill();
}
