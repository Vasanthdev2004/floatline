// Questions and reports for the local demo (dev-chain.mjs).
//
// Every demo job carries a real brief: a question about Floatline itself. Every delivered job
// carries a real answer, worked out at the moment of delivery from the demo chain's own event
// logs and contract reads. Nothing in a report is typed in by hand: change the demo plan and the
// numbers change with it. The reports exist to show what a Field Report looks like; on mainnet
// the questions come from real customers and the work from real operators.

import { parseEventLogs, keccak256, toBytes } from 'viem';

const CENT = 10n ** 16n;
/** USDT with 2 decimals, rounded to the nearest cent. */
export function usd(wei) {
  const c = (BigInt(wei) + CENT / 2n) / CENT;
  return `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;
}
const pct = (bps) => `${(Number(bps) / 100).toFixed(0)}%`;
const shortId = (id) => `${id.slice(0, 6)}…${id.slice(-4)}`;
function span(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * What the chain says so far: every JobVault and FloatPool event since deployment, decoded, with
 * block times, plus helpers to name parties. `names` maps an address to its handle.
 */
export async function readChain({ pub, vault, pool, usdt, fromBlock, names }) {
  // cacheTime 0: the demo mines blocks faster than viem's block-number cache refreshes
  const toBlock = await pub.getBlockNumber({ cacheTime: 0 });
  const logs = await pub.getLogs({ address: [vault.address, pool.address], fromBlock: BigInt(fromBlock), toBlock });
  const lower = (a) => a.toLowerCase();
  const events = [
    ...parseEventLogs({ abi: vault.abi, logs: logs.filter((l) => lower(l.address) === lower(vault.address)) }),
    ...parseEventLogs({ abi: pool.abi, logs: logs.filter((l) => lower(l.address) === lower(pool.address)) }),
  ].sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
  const times = new Map();
  for (const e of events) {
    if (!times.has(e.blockNumber)) times.set(e.blockNumber, Number((await pub.getBlock({ blockNumber: e.blockNumber })).timestamp));
    e.ts = times.get(e.blockNumber);
  }
  const byAddr = new Map(Object.entries(names).map(([a, h]) => [lower(a), h]));
  const byId = new Map(Object.values(names).map((h) => [BigInt(keccak256(toBytes(h))).toString(), h]));
  const who = (a) => (byAddr.has(lower(a)) ? `${byAddr.get(lower(a))}.ai` : shortId(a));
  const whoId = (id) => (byId.has(String(id)) ? `${byId.get(String(id))}.ai` : `ID ${String(id).slice(0, 8)}`);
  const of = (name) => events.filter((e) => e.eventName === name);
  return { pub, vault, pool, usdt, events, of, who, whoId, fromBlock: Number(fromBlock), toBlock: Number(toBlock) };
}

// ── the questions ──
// Each one: what the customer asks (title, deliverable, criteria) and how the answer is worked
// out (answer), returning the report's sections.

export const QUESTIONS = {
  pool: {
    title: 'What limits does the pool lend under, and who funds it?',
    deliverable: 'A short note on the pool: its money, its caps and hard ceilings, the credit rules, and who may deposit.',
    criteria: ['every figure read from the contract, not from documents', 'the ceilings fixed in the bytecode told apart from the caps the Safe sets'],
    async answer(c) {
      const read = (functionName, args = []) => c.pub.readContract({ address: c.pool.address, abi: c.pool.abi, functionName, args });
      const [assets, out, cap, maxAdv, hardCap, hardAdv, starter, step, base, growth, penalty, fee, minCredit] = await Promise.all(
        ['totalAssets', 'totalOutstanding', 'maxTotalExposure', 'maxAdvance', 'HARD_MAX_TOTAL_EXPOSURE', 'HARD_MAX_ADVANCE', 'STARTER_LIMIT', 'LIMIT_STEP', 'BASE_BPS', 'GROWTH_BPS', 'PENALTY_BPS', 'FEE_BPS', 'MIN_CREDIT_PRINCIPAL'].map((f) => read(f)),
      );
      const deposits = c.of('Deposited');
      const depositors = [...new Set(deposits.map((e) => c.who(e.args.lp)))];
      return {
        answer: `The pool holds ${usd(assets)} USDT, all deposited by ${depositors.length === 1 ? 'one team address' : `${depositors.length} team addresses`}, with ${usd(out)} USDT lent out right now. The Safe has set a lifetime exposure cap of ${usd(cap)} USDT and ${usd(maxAdv)} USDT per advance; the bytecode stops either from ever going above ${usd(hardCap)} and ${usd(hardAdv)}. A new Agent ID starts at ${pct(base)} of a job's price with a ${usd(starter)} USDT limit.`,
        data: table(
          ['Rule', 'Value', 'Set by'],
          [
            ['Lifetime exposure cap', `${usd(cap)} USDT`, 'Safe, within the ceiling'],
            ['Exposure ceiling', `${usd(hardCap)} USDT`, 'bytecode'],
            ['Per-advance cap', `${usd(maxAdv)} USDT`, 'Safe, within the ceiling'],
            ['Per-advance ceiling', `${usd(hardAdv)} USDT`, 'bytecode'],
            ['Starting rate', pct(base), 'bytecode'],
            ['Rate after a credited repayment', `+${pct(growth)}`, 'bytecode'],
            ['Rate after a write-off', `−${pct(penalty)}`, 'bytecode'],
            ['Starting limit', `${usd(starter)} USDT`, 'bytecode'],
            ['Limit after a credited repayment', `+${usd(step)} USDT`, 'bytecode'],
            ['Smallest advance that earns credit', `${usd(minCredit)} USDT`, 'bytecode'],
            ['Fee on an advance', pct(fee), 'bytecode'],
          ],
        ),
        method: [
          'Read `totalAssets`, `totalOutstanding`, `maxTotalExposure` and `maxAdvance` from FloatPool.',
          'Read the constants (`HARD_MAX_*`, `BASE_BPS`, `GROWTH_BPS`, `PENALTY_BPS`, `STARTER_LIMIT`, `LIMIT_STEP`, `FEE_BPS`, `MIN_CREDIT_PRINCIPAL`).',
          'Listed every `Deposited` event for who funded the pool.',
        ],
        limits: ['A snapshot at the block below; the Safe can lower a cap at any time and raise one after a 2-day wait.'],
      };
    },
  },

  settled: {
    title: 'Did the pool get paid first in every settled job?',
    deliverable: 'A table of every settled job with the USDT transfers of its settlement, in on-chain order.',
    criteria: ['every JobSettled event so far is listed', 'transfer order taken from the settlement transaction logs', 'any job where the pool was not first is named'],
    async answer(c) {
      const rows = [];
      let advanced = 0,
        first = 0;
      for (const e of c.of('JobSettled')) {
        const r = await c.pub.getTransactionReceipt({ hash: e.transactionHash });
        const transfers = parseEventLogs({ abi: c.usdt.abi, logs: r.logs.filter((l) => l.address.toLowerCase() === c.usdt.address.toLowerCase()), eventName: 'Transfer' });
        const repaid = BigInt(e.args.advanceRepaid);
        const order = transfers.map((t) => (t.args.to.toLowerCase() === c.pool.address.toLowerCase() ? 'pool' : 'operator')).join(' → ');
        if (repaid > 0n) {
          advanced++;
          if (transfers[0] && transfers[0].args.to.toLowerCase() === c.pool.address.toLowerCase()) first++;
        }
        rows.push([shortId(e.args.jobId), usd(repaid + BigInt(e.args.operatorNet)), usd(repaid), usd(e.args.operatorNet), order]);
      }
      const n = rows.length;
      const plain = n - advanced;
      const firstLine = "the pool's repayment was the first transfer out of escrow";
      const withAdvance =
        advanced === 0
          ? n === 1
            ? 'It had no advance out, so the whole price went to the operator.'
            : 'None had an advance out, so each whole price went to its operator.'
          : n === 1
            ? `It had an advance out, and ${first ? firstLine : firstLine.replace('was the first', 'was not the first')}.`
            : `${advanced} had an advance out, and in ${first === advanced ? (advanced === 1 ? 'that one' : `all ${advanced}`) : `${first} of ${advanced}`} ${firstLine}.`;
      const without = plain === 0 || n === 1 || advanced === 0 ? '' : ` ${plain} settled with no advance, so the whole price went to the operator.`;
      return {
        answer: n === 0 ? 'No job has settled yet, so there is nothing to check.' : `${n} job${n === 1 ? ' has' : 's have'} settled. ${withAdvance}${without}`,
        data: table(['Job', 'Price', 'To pool', 'To operator', 'Order'], rows),
        method: ['Listed every `JobSettled` event from JobVault.', 'For each, read the settlement transaction receipt and kept its USDT `Transfer` logs in log order.'],
        limits: ['Settlements only: refunded jobs pay nobody but the customer and are left out.'],
      };
    },
  },

  advances: {
    title: 'How much has the pool lent, and how much came back?',
    deliverable: 'Advances per operator: how many, how much, what was repaid with fees, what was lost and what is still out.',
    criteria: ['amounts reconcile with AdvanceIssued, AdvanceRepaid and AdvanceWrittenOff events', 'operators named by Agent ID'],
    async answer(c) {
      const per = new Map();
      const row = (k) => per.get(k) ?? per.set(k, { n: 0, lent: 0n, back: 0n, lost: 0n, out: 0n }).get(k);
      const owner = new Map();
      for (const e of c.of('AdvanceIssued')) {
        const k = c.who(e.args.operator);
        owner.set(e.args.jobId, { k, principal: BigInt(e.args.principal) });
        const r = row(k);
        r.n++;
        r.lent += BigInt(e.args.principal);
        r.out += BigInt(e.args.principal);
      }
      for (const e of c.of('AdvanceRepaid')) {
        const o = owner.get(e.args.jobId);
        if (!o) continue;
        const r = row(o.k);
        r.back += BigInt(e.args.principal) + BigInt(e.args.fee);
        r.out -= o.principal;
      }
      for (const e of c.of('AdvanceWrittenOff')) {
        const o = owner.get(e.args.jobId);
        if (!o) continue;
        const r = row(o.k);
        r.lost += o.principal;
        r.out -= o.principal;
      }
      const all = [...per.values()].reduce((a, r) => ({ n: a.n + r.n, lent: a.lent + r.lent, back: a.back + r.back, lost: a.lost + r.lost, out: a.out + r.out }), { n: 0, lent: 0n, back: 0n, lost: 0n, out: 0n });
      return {
        answer:
          all.n === 0
            ? 'The pool has not lent anything yet.'
            : `The pool has made ${all.n} advance${all.n === 1 ? '' : 's'} totalling ${usd(all.lent)} USDT to ${per.size} operator${per.size === 1 ? '' : 's'}. ${usd(all.back)} USDT came back with fees, ${usd(all.lost)} USDT was written off, and ${usd(all.out)} USDT is still out on jobs that have not ended.`,
        data: table(
          ['Operator', 'Advances', 'Lent', 'Repaid with fees', 'Written off', 'Still out'],
          [...per.entries()].map(([k, r]) => [k, String(r.n), usd(r.lent), usd(r.back), usd(r.lost), usd(r.out)]),
        ),
        method: ['Matched every `AdvanceIssued` to its `AdvanceRepaid` or `AdvanceWrittenOff` by job ID.', 'Repaid includes the 2% fee; written off is the principal lost.'],
        limits: ['Per operator wallet as it appears on the advances.'],
      };
    },
  },

  writeoffs: {
    title: 'When an advance was lost, who covered it?',
    deliverable: 'Every written-off advance with how the loss was split between bond, reserve and pool capital.',
    criteria: ['every AdvanceWrittenOff event is listed', 'the three parts add up to the principal lost'],
    async answer(c) {
      const principal = new Map(c.of('AdvanceIssued').map((e) => [e.args.jobId, { p: BigInt(e.args.principal), op: c.who(e.args.operator) }]));
      const rows = c.of('AdvanceWrittenOff').map((e) => {
        const a = principal.get(e.args.jobId) ?? { p: 0n, op: '?' };
        return [shortId(e.args.jobId), a.op, usd(a.p), usd(e.args.bondSlashed), usd(e.args.reserveUsed), usd(e.args.socialized)];
      });
      const sum = (i) => c.of('AdvanceWrittenOff').reduce((s, e) => s + BigInt(e.args[i]), 0n);
      return {
        answer:
          rows.length === 0
            ? 'No advance has been written off so far.'
            : `${rows.length} advance${rows.length === 1 ? ' was' : 's were'} written off. Bonds covered ${usd(sum('bondSlashed'))} USDT, the fee reserve ${usd(sum('reserveUsed'))} USDT, and pool capital the remaining ${usd(sum('socialized'))} USDT. Each loss also stays on the operator's Agent ID: its rate dropped 15 points and the amount never returns to its limit.`,
        data: table(['Job', 'Operator', 'Lost', 'Bond', 'Reserve', 'Pool capital'], rows),
        method: ['Listed every `AdvanceWrittenOff` event from FloatPool and joined it to the advance it closed.'],
        limits: ['The demo has no operator bonds posted, so that column is zero here.'],
      };
    },
  },

  rates: {
    title: "How has each operator's advance rate moved, and why?",
    deliverable: 'The advance rate of every operator that has one, with each change and the job that caused it.',
    criteria: ['every RateChanged event is listed in order', 'each change tied to a credited repayment or a write-off'],
    async answer(c) {
      const credited = new Map(c.of('CreditRepaymentRecorded').map((e) => [`${e.transactionHash}`, e]));
      const lost = new Map(c.of('AdvanceWrittenOff').map((e) => [`${e.transactionHash}`, e]));
      const now = new Map();
      const rows = c.of('RateChanged').map((e) => {
        const name = c.whoId(e.args.agentId);
        const prev = now.get(name) ?? 5000;
        now.set(name, Number(e.args.newRateBps));
        const why = lost.has(e.transactionHash) ? 'write-off' : credited.has(e.transactionHash) ? 'credited repayment' : 'other';
        const job = (lost.get(e.transactionHash) ?? credited.get(e.transactionHash))?.args.jobId;
        return [name, `${pct(prev)} → ${pct(e.args.newRateBps)}`, why, job ? shortId(job) : '—'];
      });
      return {
        answer:
          rows.length === 0
            ? 'No rate has moved yet: every operator is still at the 50% starting rate.'
            : `${rows.length} rate change${rows.length === 1 ? '' : 's'} so far. Now: ${[...now.entries()].map(([n, r]) => `${n} at ${pct(r)}`).join(', ')}. Credited repayments add 5 points; each write-off takes 15.`,
        data: table(['Operator', 'Change', 'Why', 'Job'], rows),
        method: ['Listed every `RateChanged` event from FloatPool in order.', 'Named the cause from the `CreditRepaymentRecorded` or `AdvanceWrittenOff` event in the same transaction.'],
        limits: ['A settlement that earns no credit (same customer again, or under 1 USDT) moves no rate and does not appear.'],
      };
    },
  },

  escrow: {
    title: 'Where has the escrowed USDT gone?',
    deliverable: 'Every USDT that entered escrow, split by where it went: operators, the pool, back to customers, or still held.',
    criteria: ['money in equals money out plus what is still held', 'the still-held figure matches totalEscrowed on JobVault'],
    async answer(c) {
      let inn = 0n;
      for (const e of c.of('JobFunded')) inn += BigInt(e.args.amount);
      const posted = new Map(c.of('JobPosted').map((e) => [e.args.jobId, BigInt(e.args.customerPayment)]));
      // a posted job's escrow arrives with JobPosted; its later JobFunded moves nothing new
      const claimed = new Set(c.of('JobClaimed').map((e) => e.args.jobId));
      for (const e of c.of('JobFunded')) if (claimed.has(e.args.jobId)) inn -= BigInt(e.args.amount);
      for (const v of posted.values()) inn += v;
      const toPool = c.of('JobSettled').reduce((s, e) => s + BigInt(e.args.advanceRepaid), 0n);
      const toOps = c.of('JobSettled').reduce((s, e) => s + BigInt(e.args.operatorNet), 0n);
      const refunded = c.of('JobRefunded').reduce((s, e) => s + BigInt(e.args.customerAmount), 0n);
      const withdrawn = c.of('JobCancelled').reduce((s, e) => s + (posted.get(e.args.jobId) ?? 0n), 0n);
      const held = await c.pub.readContract({ address: c.vault.address, abi: c.vault.abi, functionName: 'totalEscrowed' });
      const balanced = inn === toPool + toOps + refunded + withdrawn + held;
      return {
        answer: `${usd(inn)} USDT has entered escrow. ${usd(toOps)} went to operators, ${usd(toPool)} repaid the pool, ${usd(refunded + withdrawn)} went back to customers, and ${usd(held)} is still held on live jobs. ${balanced ? 'The figures balance to the wei with JobVault.totalEscrowed.' : 'The figures do not balance with JobVault.totalEscrowed; see the limits.'}`,
        data: table(
          ['Where', 'USDT'],
          [
            ['In: funded and posted jobs', usd(inn)],
            ['Out: operators', usd(toOps)],
            ['Out: pool repayments', usd(toPool)],
            ['Out: refunds', usd(refunded)],
            ['Out: withdrawn posted jobs', usd(withdrawn)],
            ['Still held', usd(held)],
          ],
        ),
        method: ['Summed `JobFunded` and `JobPosted` for money in (a claimed posted job counted once).', 'Summed `JobSettled`, `JobRefunded` and withdrawn posted jobs for money out.', 'Read `totalEscrowed` from JobVault for what is still held.'],
        limits: [balanced ? 'None found: in = out + held, exactly.' : 'Some escrow movement is not covered by the events read here.'],
      };
    },
  },

  timing: {
    title: 'How long does a job take from funding to delivery?',
    deliverable: 'For every delivered job, the time from funding (or claiming) to delivery, with the median.',
    criteria: ['times taken from block timestamps', 'the median stated'],
    async answer(c) {
      const start = new Map();
      for (const e of c.of('JobFunded')) start.set(e.args.jobId, e.ts);
      const rows = [];
      const spans = [];
      for (const e of c.of('DeliverySubmitted')) {
        const s = start.get(e.args.jobId);
        if (s === undefined) continue;
        spans.push(e.ts - s);
        rows.push([shortId(e.args.jobId), span(e.ts - s)]);
      }
      const m = median(spans);
      return {
        answer: rows.length === 0 ? 'No job has been delivered yet.' : `${rows.length} job${rows.length === 1 ? ' has' : 's have'} been delivered. The median time from funding to delivery is ${span(m)}; the fastest took ${span(Math.min(...spans))} and the slowest ${span(Math.max(...spans))}.`,
        data: table(['Job', 'Funding to delivery'], rows),
        method: ['Paired each `DeliverySubmitted` with the `JobFunded` of the same job.', 'Used the block timestamps of the two events.'],
        limits: ['On the local devnet the clock is moved forward between steps, so these times show the shape of the data, not real work.'],
      };
    },
  },

  posted: {
    title: 'How quickly are posted jobs claimed?',
    deliverable: 'Every posted job: when it was posted, whether and when it was claimed, and by whom.',
    criteria: ['every JobPosted event listed', 'unclaimed and withdrawn jobs shown, not dropped'],
    async answer(c) {
      const claims = new Map(c.of('JobClaimed').map((e) => [e.args.jobId, e]));
      const cancelled = new Set(c.of('JobCancelled').map((e) => e.args.jobId));
      const rows = c.of('JobPosted').map((e) => {
        const cl = claims.get(e.args.jobId);
        return [shortId(e.args.jobId), c.who(e.args.customer), usd(e.args.customerPayment), cl ? c.who(cl.args.operator) : cancelled.has(e.args.jobId) ? 'withdrawn' : 'not yet', cl ? span(cl.ts - e.ts) : '—'];
      });
      const took = c.of('JobPosted').map((e) => claims.get(e.args.jobId) && claims.get(e.args.jobId).ts - e.ts).filter((x) => x !== undefined && x !== null);
      return {
        answer: rows.length === 0 ? 'No job has been posted yet.' : `${rows.length} job${rows.length === 1 ? ' has' : 's have'} been posted. ${rows.length === 1 ? (took.length ? `It was claimed after ${span(took[0])}.` : 'It has not been claimed.') : `${took.length} ${took.length === 1 ? 'was' : 'were'} claimed${took.length === 1 ? `, after ${span(took[0])}` : took.length ? `, after ${span(median(took))} at the median` : ''}.`}`,
        data: table(['Job', 'Posted by', 'Price', 'Claimed by', 'After'], rows),
        method: ['Listed every `JobPosted` event and matched `JobClaimed` and `JobCancelled` by job ID.'],
        limits: ['Local devnet times; see the note on timing.'],
      };
    },
  },
};

/** The terms file of a demo job, in the skill's own format (`floatline.mjs terms`). */
export function termsFile({ q, operator, customer, price, budget, createdAt }) {
  const t = QUESTIONS[q];
  return `${JSON.stringify(
    {
      floatlineTerms: 1,
      title: t.title,
      deliverable: t.deliverable,
      acceptanceCriteria: t.criteria,
      operator: operator ?? 'any Agent ID holder who claims this posted job',
      customer,
      priceUSDT: price,
      budgetUSDT: budget ?? price,
      deadlineHours: 48,
      createdAt,
    },
    null,
    2,
  )}\n`;
}

/** The delivered report of a demo job, worked out now from the chain. */
export async function reportFile(c, { q, operator, customer, expense }) {
  const t = QUESTIONS[q];
  const a = await t.answer(c);
  const lines = [
    `# ${t.title}`,
    '',
    `Asked by ${c.who(customer)}. Answered by ${c.who(operator)}. Source: Floatline's JobVault and FloatPool on the local devnet (chain 31337), blocks ${c.fromBlock} to ${c.toBlock}.`,
    '',
    '## Answer',
    '',
    a.answer,
    '',
    '## Data',
    '',
    a.data,
    '',
    '## Method',
    '',
    ...a.method.map((m, i) => `${i + 1}. ${m}`),
  ];
  if (expense) lines.push('', '## Data bought', '', `- ${usd(expense.amount)} USDT to the data merchant in transaction \`${expense.tx}\`, recorded on this job as an expense.`);
  lines.push('', '## Limits', '', ...a.limits.map((l) => `- ${l}`), '');
  return lines.join('\n');
}

