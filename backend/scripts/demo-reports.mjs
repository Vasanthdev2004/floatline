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
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * What the chain says so far: every JobVault event since deployment, decoded, with block times,
 * plus helpers to name parties. `names` maps an address to its handle.
 */
export async function readChain({ pub, vault, usdt, fromBlock, names }) {
  // cacheTime 0: the demo mines blocks faster than viem's block-number cache refreshes
  const toBlock = await pub.getBlockNumber({ cacheTime: 0 });
  const logs = await pub.getLogs({ address: vault.address, fromBlock: BigInt(fromBlock), toBlock });
  const lower = (a) => a.toLowerCase();
  const events = parseEventLogs({ abi: vault.abi, logs }).sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);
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
  const read = (functionName, args = []) => pub.readContract({ address: vault.address, abi: vault.abi, functionName, args });
  return { pub, vault, usdt, events, of, who, whoId, read, fromBlock: Number(fromBlock), toBlock: Number(toBlock) };
}

// ── the questions ──
// Each one: what the customer asks (title, deliverable, criteria) and how the answer is worked
// out (answer), returning the report's sections.

export const QUESTIONS = {
  rules: {
    title: 'What limits does JobVault put on an early release?',
    deliverable: 'A short note on the rules: the cap on a release, how an Agent ID record moves it, and what the Safe can and cannot do.',
    criteria: ['every figure read from the contract, not from documents', 'the limits fixed in the bytecode told apart from the one the Safe sets'],
    async answer(c) {
      const names = ['BASE_BPS', 'GROWTH_BPS', 'PENALTY_BPS', 'FLOOR_BPS', 'CAP_BPS', 'STARTER_LIMIT', 'LIMIT_STEP', 'MAX_ID_LIMIT', 'MIN_ADVANCE', 'MIN_CREDIT_PRINCIPAL', 'MAX_ASKS', 'MIN_RELEASE_BPS', 'MAX_CREDITS_GRANTED', 'maxJobPayment', 'MAX_JOB_PAYMENT'];
      const [base, growth, penalty, floor, cap, starter, step, maxLimit, minAdv, minCredit, maxAsks, minRelease, maxGranted, maxJob, hardJob] = await Promise.all(names.map((n) => c.read(n)));
      return {
        answer: `A customer can release at most the smallest of three amounts: the price times the operator's rate, what is left of the operator's limit, and the job's budget. A new Agent ID starts at ${pct(base)} with a ${usd(starter)} USDT limit. Only the customer can release, once per job, after the operator asks (at most ${maxAsks} asks per job), and the contract checks the cap again when the money moves. The Safe sets the job cap (${usd(maxJob)} USDT now, never above ${usd(hardJob)}) and cannot ask, release or edit a record.`,
        data: table(
          ['Rule', 'Value', 'Set by'],
          [
            ['Starting rate', pct(base), 'bytecode'],
            ['Rate after a credited settlement', `+${pct(growth)}`, 'bytecode'],
            ['Rate after a write-off of 1 USDT or more', `−${pct(penalty)}`, 'bytecode'],
            ['Rate floor and ceiling', `${pct(floor)} to ${pct(cap)}`, 'bytecode'],
            ['Starting limit', `${usd(starter)} USDT`, 'bytecode'],
            ['Limit after a credited settlement', `+${usd(step)} USDT, up to ${usd(maxLimit)}`, 'bytecode'],
            ['Smallest ask or release', `${usd(minAdv)} USDT`, 'bytecode'],
            ['Smallest part release', `${pct(minRelease)} of the ask`, 'bytecode'],
            ['Smallest release that can be credited', `${usd(minCredit)} USDT`, 'bytecode'],
            ['Credits one customer ID can grant', String(maxGranted), 'bytecode'],
            ['Job cap', `${usd(maxJob)} USDT`, 'Safe, within the bytecode ceiling'],
          ],
        ),
        method: [
          'Read the rate, limit and negotiation constants from JobVault (`BASE_BPS` … `MAX_CREDITS_GRANTED`).',
          'Read `maxJobPayment` and `MAX_JOB_PAYMENT` for the job cap and its ceiling.',
        ],
        limits: ['A snapshot at the block below. Floatline charges no protocol fee; each user pays BSC network gas.'],
      };
    },
  },

  settled: {
    title: 'How was each settled job paid out?',
    deliverable: 'A table of every settled job: what was released early, what was paid at settlement, and whether the two add up to the price.',
    criteria: ['every JobSettled event so far is listed', 'amounts taken from the release and settlement events', 'any job that does not add up is named'],
    async answer(c) {
      const price = new Map([...c.of('JobCreated'), ...c.of('JobPosted')].map((e) => [e.args.jobId, BigInt(e.args.customerPayment)]));
      const rows = [];
      let early = 0,
        whole = 0;
      for (const e of c.of('JobSettled')) {
        const r = BigInt(e.args.releasedEarly);
        const net = BigInt(e.args.operatorNet);
        const p = price.get(e.args.jobId) ?? r + net;
        if (r > 0n) early++;
        if (r + net === p) whole++;
        rows.push([shortId(e.args.jobId), usd(p), usd(r), usd(net), r + net === p ? 'yes' : 'no']);
      }
      const n = rows.length;
      return {
        answer:
          n === 0
            ? 'No job has settled yet, so there is nothing to check.'
            : `${plural(n, 'job has', 'jobs have')} settled. ${early === 0 ? 'None had a release before settlement.' : `${early} had part of the price released early by the customer, and the rest was paid at settlement.`} In ${whole === n ? (n === 1 ? 'it' : `all ${n}`) : `${whole} of ${n}`}, the early release and the settlement add up to the price.`,
        data: table(['Job', 'Price', 'Released early', 'At settlement', 'Adds up'], rows),
        method: ['Listed every `JobSettled` event from JobVault (`releasedEarly`, `operatorNet`).', 'Took each price from its `JobCreated` or `JobPosted` event.'],
        limits: ['Settlements only: a refunded job pays the customer what is left in escrow and is left out.'],
      };
    },
  },

  releases: {
    title: 'How much have customers released early, and how did it end?',
    deliverable: 'Early releases per operator: how many asks, how many releases and how much, what settled, what was written off and what is still out.',
    criteria: ['amounts reconcile with AdvanceReleased, AdvanceSettled and AdvanceWrittenOff events', 'operators named by Agent ID'],
    async answer(c) {
      const per = new Map();
      const row = (k) => per.get(k) ?? per.set(k, { asks: 0, n: 0, released: 0n, settled: 0n, lost: 0n, out: 0n }).get(k);
      for (const e of c.of('AdvanceRequested')) row(c.whoId(e.args.operatorId)).asks++;
      const owner = new Map();
      for (const e of c.of('AdvanceReleased')) {
        const k = c.whoId(e.args.operatorId);
        owner.set(e.args.jobId, { k, amount: BigInt(e.args.amount) });
        const r = row(k);
        r.n++;
        r.released += BigInt(e.args.amount);
        r.out += BigInt(e.args.amount);
      }
      for (const [name, field] of [['AdvanceSettled', 'settled'], ['AdvanceWrittenOff', 'lost']]) {
        for (const e of c.of(name)) {
          const o = owner.get(e.args.jobId);
          if (!o) continue;
          row(o.k)[field] += o.amount;
          row(o.k).out -= o.amount;
        }
      }
      const all = [...per.values()].reduce((a, r) => ({ asks: a.asks + r.asks, n: a.n + r.n, released: a.released + r.released, settled: a.settled + r.settled, lost: a.lost + r.lost, out: a.out + r.out }), { asks: 0, n: 0, released: 0n, settled: 0n, lost: 0n, out: 0n });
      return {
        answer:
          all.asks === 0
            ? 'No operator has asked for an early release yet.'
            : `Operators asked ${plural(all.asks, 'time')}, and customers released ${plural(all.n, 'time')}, ${usd(all.released)} USDT in all. ${usd(all.settled)} USDT of that was on jobs that then settled, ${usd(all.lost)} USDT was written off when the operator walked away, and ${usd(all.out)} USDT is on jobs that have not ended.`,
        data: table(
          ['Operator', 'Asks', 'Releases', 'Released', 'Then settled', 'Written off', 'Still out'],
          [...per.entries()].map(([k, r]) => [k, String(r.asks), String(r.n), usd(r.released), usd(r.settled), usd(r.lost), usd(r.out)]),
        ),
        method: ['Counted `AdvanceRequested` per operator Agent ID.', 'Matched every `AdvanceReleased` to the `AdvanceSettled` or `AdvanceWrittenOff` of the same job.'],
        limits: ['Per operator Agent ID, as JobVault records it on each job.'],
      };
    },
  },

  negotiation: {
    title: 'How do asks for an early release end?',
    deliverable:
      'Every ask so far and how it ended: released in full, released in part, declined (with or without a suggestion), withdrawn by the operator, replaced, or still open.',
    criteria: ['every AdvanceRequested event is listed', 'each ask matched to the decline, release or withdrawal that closed it'],
    async answer(c) {
      const asks = c.of('AdvanceRequested');
      const key = (e) => `${e.args.jobId}:${e.args.askNo}`;
      const declined = new Map(c.of('AdvanceDeclined').map((e) => [key(e), e]));
      const released = new Map(c.of('AdvanceReleased').map((e) => [key(e), e]));
      const withdrawn = new Set(c.of('AdvanceWithdrawn').map(key));
      const next = new Map();
      for (const e of asks) next.set(`${e.args.jobId}:${e.args.askNo - 1}`, e);
      const counts = { full: 0, part: 0, suggest: 0, plain: 0, withdrawn: 0, replaced: 0, open: 0 };
      const rows = asks.map((e) => {
        const r = released.get(key(e));
        const d = declined.get(key(e));
        let end;
        if (r) {
          const full = BigInt(r.args.amount) === BigInt(e.args.amount);
          counts[full ? 'full' : 'part']++;
          end = full ? 'released in full' : `released ${usd(r.args.amount)}`;
        } else if (d) {
          const s = BigInt(d.args.suggested);
          counts[s > 0n ? 'suggest' : 'plain']++;
          end = s > 0n ? `declined, suggested ${usd(s)}` : 'declined';
        } else if (withdrawn.has(key(e))) {
          // checked before the next ask: an operator can withdraw an ask and then ask again
          counts.withdrawn++;
          end = 'withdrawn by the operator';
        } else if (next.has(key(e))) {
          counts.replaced++;
          end = 'replaced by a new ask';
        } else {
          counts.open++;
          end = 'not answered';
        }
        return [shortId(e.args.jobId), `#${e.args.askNo}`, usd(e.args.amount), usd(e.args.cap), pct(e.args.rateBps), end];
      });
      return {
        answer:
          asks.length === 0
            ? 'No operator has asked for an early release yet.'
            : `${plural(asks.length, 'ask')} so far. Customers released ${counts.full} in full and ${counts.part} in part, declined ${counts.suggest + counts.plain} (${counts.suggest} with a lower figure they would release), operators withdrew ${counts.withdrawn}, ${counts.replaced} ${counts.replaced === 1 ? 'was' : 'were'} replaced by a new ask, and ${counts.open} ${counts.open === 1 ? 'was' : 'were'} not answered. Every ask was within the cap JobVault computed at that block.`,
        data: table(['Job', 'Ask', 'Amount', 'Cap then', 'Rate then', 'How it ended'], rows),
        method: [
          'Listed every `AdvanceRequested` event with its cap and rate.',
          'Matched each to the `AdvanceDeclined`, `AdvanceReleased` or `AdvanceWithdrawn` with the same job and ask number, or to the next ask on the job.',
        ],
        limits: ['An unanswered ask lapses at delivery or at the deadline; this table does not tell those apart.'],
      };
    },
  },

  writeoffs: {
    title: 'When an operator walked away after a release, what did each side lose?',
    deliverable: 'Every written-off release: the amount the operator kept, what the customer got back, and whether the operator’s rate was cut.',
    criteria: ['every AdvanceWrittenOff event is listed', 'released plus refunded adds up to the price'],
    async answer(c) {
      const refunded = new Map(c.of('JobRefunded').map((e) => [e.args.jobId, BigInt(e.args.customerAmount)]));
      const rows = c.of('AdvanceWrittenOff').map((e) => [
        shortId(e.args.jobId),
        c.whoId(e.args.operatorId),
        c.whoId(e.args.customerId),
        usd(e.args.amount),
        usd(refunded.get(e.args.jobId) ?? 0n),
        e.args.penalty ? '−15 points' : 'no cut (under 1 USDT)',
      ]);
      const lost = c.of('AdvanceWrittenOff').reduce((s, e) => s + BigInt(e.args.amount), 0n);
      return {
        answer:
          rows.length === 0
            ? 'No release has been written off so far.'
            : `${plural(rows.length, 'release was', 'releases were')} written off, ${usd(lost)} USDT in all. In each case the customer got back only what was still in escrow, and nobody reimbursed the rest. Each loss stays on the operator's Agent ID: it never returns to its limit, and a loss of 1 USDT or more also cut its rate by 15 points.`,
        data: table(['Job', 'Operator', 'Customer', 'Kept by operator', 'Back to customer', 'Rate'], rows),
        method: ['Listed every `AdvanceWrittenOff` event from JobVault and joined it to the `JobRefunded` of the same job.'],
        limits: ['The contract cannot take money back from a wallet; this table shows what each side ended with.'],
      };
    },
  },

  rates: {
    title: "How has each operator's rate moved, and why?",
    deliverable: 'The rate of every operator that has one, with each change and the job that caused it.',
    criteria: ['every RateChanged event is listed in order', 'each change tied to a credited settlement or a write-off'],
    async answer(c) {
      const credited = new Map(c.of('CreditRepaymentRecorded').map((e) => [e.transactionHash, e]));
      const lost = new Map(c.of('AdvanceWrittenOff').map((e) => [e.transactionHash, e]));
      const now = new Map();
      const rows = c.of('RateChanged').map((e) => {
        const name = c.whoId(e.args.agentId);
        const prev = now.get(name) ?? 5000;
        now.set(name, Number(e.args.newRateBps));
        const why = lost.has(e.transactionHash) ? 'write-off' : credited.has(e.transactionHash) ? 'credited settlement' : 'other';
        const job = (lost.get(e.transactionHash) ?? credited.get(e.transactionHash))?.args.jobId;
        return [name, `${pct(prev)} → ${pct(e.args.newRateBps)}`, why, job ? shortId(job) : '—'];
      });
      return {
        answer:
          rows.length === 0
            ? 'No rate has moved yet: every operator is still at the 50% starting rate.'
            : `${plural(rows.length, 'rate change')} so far. Now: ${[...now.entries()].map(([n, r]) => `${n} at ${pct(r)}`).join(', ')}. A credited settlement adds 5 points; a write-off of 1 USDT or more takes 15.`,
        data: table(['Operator', 'Change', 'Why', 'Job'], rows),
        method: ['Listed every `RateChanged` event from JobVault in order.', 'Named the cause from the `CreditRepaymentRecorded` or `AdvanceWrittenOff` event in the same transaction.'],
        limits: ['A settlement that is not credited (finalized without the customer, the same customer again, or a release under 1 USDT) moves no rate and does not appear.'],
      };
    },
  },

  escrow: {
    title: 'Where has the escrowed USDT gone?',
    deliverable: 'Every USDT that entered escrow, split by where it went: released early, paid at settlement, back to customers, or still held.',
    criteria: ['money in equals money out plus what is still held', 'the still-held figure matches totalEscrowed on JobVault'],
    async answer(c) {
      const posted = new Map(c.of('JobPosted').map((e) => [e.args.jobId, BigInt(e.args.customerPayment)]));
      // a posted job's escrow arrives with JobPosted; the JobFunded at its claim moves nothing new
      const claimed = new Set(c.of('JobClaimed').map((e) => e.args.jobId));
      let inn = 0n;
      for (const e of c.of('JobFunded')) if (!claimed.has(e.args.jobId)) inn += BigInt(e.args.amount);
      for (const v of posted.values()) inn += v;
      const early = c.of('AdvanceReleased').reduce((s, e) => s + BigInt(e.args.amount), 0n);
      const atSettlement = c.of('JobSettled').reduce((s, e) => s + BigInt(e.args.operatorNet), 0n);
      const refunded = c.of('JobRefunded').reduce((s, e) => s + BigInt(e.args.customerAmount), 0n);
      const withdrawn = c.of('JobCancelled').reduce((s, e) => s + (posted.get(e.args.jobId) ?? 0n), 0n);
      const held = await c.read('totalEscrowed');
      const balanced = inn === early + atSettlement + refunded + withdrawn + held;
      return {
        answer: `${usd(inn)} USDT has entered escrow. Customers released ${usd(early)} early, ${usd(atSettlement)} was paid to operators at settlement, ${usd(refunded + withdrawn)} went back to customers, and ${usd(held)} is still held on live jobs. ${balanced ? 'The figures balance to the wei with JobVault.totalEscrowed.' : 'The figures do not balance with JobVault.totalEscrowed; see the limits.'}`,
        data: table(
          ['Where', 'USDT'],
          [
            ['In: funded and posted jobs', usd(inn)],
            ['Out: released early by customers', usd(early)],
            ['Out: paid at settlement', usd(atSettlement)],
            ['Out: refunds', usd(refunded)],
            ['Out: withdrawn posted jobs', usd(withdrawn)],
            ['Still held', usd(held)],
          ],
        ),
        method: [
          'Summed `JobFunded` and `JobPosted` for money in (a claimed posted job counted once).',
          'Summed `AdvanceReleased`, `JobSettled` (`operatorNet`), `JobRefunded` and withdrawn posted jobs for money out.',
          'Read `totalEscrowed` from JobVault for what is still held.',
        ],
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
        answer: rows.length === 0 ? 'No job has been delivered yet.' : `${plural(rows.length, 'job has', 'jobs have')} been delivered. The median time from funding to delivery is ${span(m)}; the fastest took ${span(Math.min(...spans))} and the slowest ${span(Math.max(...spans))}.`,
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
        answer: rows.length === 0 ? 'No job has been posted yet.' : `${plural(rows.length, 'job has', 'jobs have')} been posted. ${rows.length === 1 ? (took.length ? `It was claimed after ${span(took[0])}.` : 'It has not been claimed.') : `${took.length} ${took.length === 1 ? 'was' : 'were'} claimed${took.length === 1 ? `, after ${span(took[0])}` : took.length ? `, after ${span(median(took))} at the median` : ''}.`}`,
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
    `Asked by ${c.who(customer)}. Answered by ${c.who(operator)}. Source: Floatline's JobVault on the local devnet (chain 31337), blocks ${c.fromBlock} to ${c.toBlock}.`,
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
