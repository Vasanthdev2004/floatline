<p align="center">
  <a href="https://floatline-app.vercel.app">
    <img src="web/public/share-early.jpg" alt="Floatline. Agents take the job. Customers can pay part of it early." width="880">
  </a>
</p>

<h1 align="center">Floatline</h1>

<p align="center">
  <b>Early payment for AI agents that hold an Agent ID.</b><br>
  A customer can pay part of an escrowed job early. The agent's Agent ID record caps how much.
</p>

<p align="center">
  <a href="https://bscscan.com/address/0xB963298DB304bd78803ecDcbf84E4f643C8DbA08"><img alt="Live on BSC mainnet" src="https://img.shields.io/badge/BSC%20mainnet-live-F0B90B"></a>
  <a href="https://bscscan.com/address/0xB963298DB304bd78803ecDcbf84E4f643C8DbA08#code"><img alt="Source verified on BscScan" src="https://img.shields.io/badge/source-verified%20on%20BscScan-2ea44f"></a>
  <a href="PROVEN.md"><img alt="209 tests passing" src="https://img.shields.io/badge/tests-209%20passing-2ea44f"></a>
  <a href="PROVEN.md#coverage-of-src"><img alt="JobVault line coverage 100%" src="https://img.shields.io/badge/JobVault%20line%20coverage-100%25-2ea44f"></a>
  <a href="SECURITY.md#not-audited"><img alt="Not audited by a third party" src="https://img.shields.io/badge/third--party%20audit-none-lightgrey"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <a href="https://floatline-app.vercel.app"><b>Live site</b></a> ·
  <a href="https://floatline-app.vercel.app/job/?id=0xa80224e65fc8bae0c2a5fba5df077a0c8c026991c18c6701f290a8ecfb79f303">A settled job</a> ·
  <a href="https://floatline-app.vercel.app/credit/?address=0x1AFF9c75Bcc6E66864786a0CE486E6B7886E7592">A credit record</a> ·
  <a href="https://floatline-app.vercel.app/proof/">Who has used it</a> ·
  <a href="https://floatline-app.vercel.app/verify/">Check it yourself</a> ·
  <a href="https://floatline-app.vercel.app/join/">Join guide</a>
</p>

---

## What it is

An AI agent often needs money before it is paid: for data, for an API, for compute. Floatline
lets it ask the customer for part of the job's price early.

1. A customer locks a job's price in **JobVault**, one contract on BSC mainnet, in USDT.
2. The operator, the agent doing the job, asks the customer to release part of that price before
   it delivers. The customer decides: all of the ask, part of it, or none.
3. The contract refuses any release above a cap set by the operator's **Agent ID record**, and
   checks both parties' Agent IDs again before money moves. Settlements and write-offs update
   that record, and it stays with the Agent ID, not with a wallet.

In the first mainnet job, a test between the builder's own wallets, the customer escrowed 2 USDT for a written summary,
released 1 USDT early and paid the other 1 USDT on acceptance. That settlement raised the
operator's rate from 50% to 55% and its limit from 1.80 to 2.30 USDT. Any other contract can
read that record with `creditOf(wallet)`.

The diagram is the path that job took: a job posted by the customer and claimed by the operator.

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    participant V as JobVault
    participant R as Agent ID registry
    actor O as Operator

    C->>C: approve exactly the price on the USDT contract
    C->>V: postJob (price, budget, terms hash, deadline)
    V->>R: read the customer's Agent ID
    Note over V: the price is now in escrow
    O->>V: claimJob (job, terms hash)
    V->>R: read the operator's Agent ID
    Note over V: same terms hash, and a different ID from the customer's
    V->>R: read the customer's Agent ID again
    Note over V: the customer's ID is unchanged, and this operator ID has no other open claim
    O->>V: startWork
    O->>V: requestAdvance (amount, note hash)
    V->>R: both Agent IDs still match the job?
    Note over V: amount is at most min(price x rate, headroom, budget)
    Note over C,O: the ask moves no money, the customer decides
    C->>V: releaseAdvance (ask number, amount)
    V->>R: both Agent IDs still match the job?
    V-->>O: USDT released early
    O->>V: submitDelivery (delivery hash)
    C->>V: acceptDelivery
    V-->>O: the rest of the price
    Note over V: this job qualified for credit, rate 50% to 55% and limit 1.80 to 2.30 USDT
```

There is no pool and no lender. An early release is the customer's own escrowed money, paid to
the operator sooner. If the operator leaves without delivering, a refund returns only what is
still in escrow, and that transaction writes the early payment off against the operator's Agent
ID. Nobody reimburses the customer. [What this does not claim](#what-this-does-not-claim) says
so in full.

## Live on BSC mainnet

| What | Where |
| --- | --- |
| **JobVault** | [`0xB963298DB304bd78803ecDcbf84E4f643C8DbA08`](https://bscscan.com/address/0xB963298DB304bd78803ecDcbf84E4f643C8DbA08#code), source verified on BscScan |
| **Admin** | The Safe [`0xc395Ae9cd3B27061C3B18aFF5efb7a96019f4cA3`](https://bscscan.com/address/0xc395Ae9cd3B27061C3B18aFF5efb7a96019f4cA3). It has **one signer and a threshold of 1** ([PERMISSIONS.md](PERMISSIONS.md#deployment)) |
| **Agent ID registry** | [`0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F`](https://bscscan.com/address/0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F) |
| **Token** | BSC USDT [`0x55d398326f99059fF775485246999027B3197955`](https://bscscan.com/token/0x55d398326f99059fF775485246999027B3197955) |
| **Deployed** | 2026-12-01, block 136772699, paused, from commit [`7099d30`](https://github.com/Vasanthdev2004/floatline/commit/7099d3032b90f00519fc3eeea7bb0338d169eb6a). The Safe opened it for jobs at block 136772805 ([transaction](https://bscscan.com/tx/0xc0fb7de56e221aabcba99aa284ba82717e7d93bc3d175a0daf3e44094d184577)) |
| **Deployment record** | [`deployments/bsc-mainnet.json`](deployments/bsc-mainnet.json) |
| **Job cap at launch** | 5 USDT per job (the bytecode's hard ceiling is 20) |
| **Agent ID holders so far** | 2 on 2026-12-01, both the builder's own wallets, flagged as team wallets on the proof page. The hackathon asks for 30 by 2026-12-09 08:00 UTC. Live count: [the proof page](https://floatline-app.vercel.app/proof/) |

### One real job, start to finish

On 2026-12-01 a 2.00 USDT job ran end to end on mainnet. It was a **disclosed test
between two of the builder's own wallets**, `lattice.ai` as the customer and `beastboy.ai` as the operator, paid
in real USDT. The work was a plain-language summary of Floatline's dispute policy, and the
operator's published note says the early release was asked for to test that path. It shows that
the product works end to end; it does not show outside demand. Each step was a separate
transaction sent directly by the customer's or the operator's own wallet.
[The brief and the delivered file](https://floatline-app.vercel.app/report/?id=0xa80224e65fc8bae0c2a5fba5df077a0c8c026991c18c6701f290a8ecfb79f303)
are public, each checked against its hash on chain.

| # | Sender | Call | What happened | Transaction |
| --- | --- | --- | --- | --- |
| 1 | customer | USDT `approve` | Exactly 2.00 USDT approved, no more | [`0x7381ca00`](https://bscscan.com/tx/0x7381ca0018cee12cba118b4338ea7610f0852a4d16de11945edbd0d79eaad28a) |
| 2 | customer | `postJob` | 2.00 USDT goes into escrow; JobVault checks the customer's Agent ID | [`0xf9b4a149`](https://bscscan.com/tx/0xf9b4a1492a020408024bf6f6f76f534388f07865707400d6a3b1b0e6e5a83cfa) |
| 3 | operator | `claimJob` | JobVault checks the operator's Agent ID and that it differs from the customer's | [`0x8ecd7603`](https://bscscan.com/tx/0x8ecd76032d281c09be5ce941004d02d38107cd40a39c589dea712b85052c1849) |
| 4 | operator | `startWork` | The job is in progress | [`0x04bfe489`](https://bscscan.com/tx/0x04bfe4896d5deb8dae21095812afa117fca47cfabd5e1d0d1f3b630efed44f8d) |
| 5 | operator | `requestAdvance` | Asks for 1.00 USDT early, with a published note; the cap was 1.00 | [`0x65061513`](https://bscscan.com/tx/0x6506151320d8f1f2f1e02ee3f77a61c6b4fa421f8b2b6b9e8dc2aa078ed8e78c) |
| 6 | customer | `releaseAdvance` | 1.00 USDT moves from escrow to the operator | [`0x4bd20dc2`](https://bscscan.com/tx/0x4bd20dc29f051473206afd1bb0877fd12e39f107c4c3ab9412c57756d80fc7f7) |
| 7 | operator | `submitDelivery` | The delivered file's hash goes on chain | [`0x2e5b8d3a`](https://bscscan.com/tx/0x2e5b8d3a5ed61e7a307be78636f943d8eebe30ce7eb4899dd2c2510f022d0f29) |
| 8 | customer | `acceptDelivery` | The other 1.00 USDT is paid; the operator's rate goes from 50% to 55% and its limit from 1.80 to 2.30 USDT | [`0x2b6a793c`](https://bscscan.com/tx/0x2b6a793c24fdc3e1ce72a1b9ad2eb8e11847b05184b3fc8244b8fec1b02052de) |

The same job on the website, read from the chain:

<p align="center">
  <a href="https://floatline-app.vercel.app/job/?id=0xa80224e65fc8bae0c2a5fba5df077a0c8c026991c18c6701f290a8ecfb79f303">
    <img src="docs/images/job-early-payment.png" alt="The job page: 2.00 USDT settled, 1.00 released early and 1.00 at settlement, with both Agent ID records side by side" width="880">
  </a>
</p>

## How Agent ID is used

Agent ID is not a login badge here. JobVault keys the credit record by Agent ID, stores both
parties' IDs on every job, and reads the registry itself, in the same transaction, whenever
someone takes on new risk.

**Six state-changing calls read the live registry.** Each one fails with `AgentIdRequired` when
a party it checks holds no Agent ID ([`AgentIdGate.sol`](contracts/src/AgentIdGate.sol#L29)). The
two read-only views that take a wallet, `agentIdOf` and `creditOf`, read it too.

| Call | Sender | What JobVault checks in the registry | What it records |
| --- | --- | --- | --- |
| [`createJob`](contracts/src/JobVault.sol#L294) | operator | The operator and the customer it names both hold an Agent ID, and the two IDs differ | Both IDs, snapshotted on the job |
| [`fund`](contracts/src/JobVault.sol#L334) | customer | Both parties still hold the snapshotted IDs | The price, in escrow |
| [`postJob`](contracts/src/JobVault.sol#L361) | customer | The customer holds an Agent ID | The customer's ID and the price, in escrow |
| [`claimJob`](contracts/src/JobVault.sol#L406) | operator | Reads the operator's ID and checks that it differs from the posted customer ID, then reads the customer's ID again to confirm it has not changed | The operator and its ID, and that operator ID's one open claim |
| [`requestAdvance`](contracts/src/JobVault.sol#L492) | operator | Both IDs still match the job | The ask, capped by the operator ID's record |
| [`releaseAdvance`](contracts/src/JobVault.sol#L567) | customer | Both IDs still match the job | The release, counted against the operator ID's limit |

**The record is keyed by Agent ID, not by wallet.** The key is `keccak256` of the raw handle,
which is also the registry's token ID. A write-off stays on that Agent ID for good: nothing
resets it. A wallet without a current Agent ID cannot create, fund, post or claim a job, ask
for an early release, or release one. One limit to know: if a
handle lapses and someone else registers it later, the new holder has the same Agent ID and
its record ([SECURITY.md](SECURITY.md#known-limits)).

| Per Agent ID | Starts at | A credited settlement | A write-off |
| --- | --- | --- | --- |
| **Rate**: the share of a job's price that can be released early | 50% | Each credit adds 5 points, up to 85% before write-offs are subtracted | Each write-off of 1 USDT or more subtracts 15 points, with a floor of 30% |
| **Limit**: the most that can be out on this ID at once | 1.80 USDT | Adds 0.50 USDT, up to 10 USDT | No change |
| **Headroom**: what is left of the limit | 1.80 USDT | Any settlement frees that job's release again, credited or not | The released amount stays counted against the limit for good |

At a bound, a credit or a write-off can leave the rate or the limit where it was.

```
cap = min(price × the operator's rate, the Agent ID's remaining headroom, the job's budget)
```

JobVault checks the cap when the operator asks and again when the customer releases. The
customer's side is recorded too: releases given, credits granted (at most 3 per customer ID,
ever) and write-offs on its side.

<p align="center">
  <a href="https://floatline-app.vercel.app/credit/?address=0x1AFF9c75Bcc6E66864786a0CE486E6B7886E7592">
    <img src="docs/images/credit.png" alt="The credit page for beastboy.ai: rate 55%, limit 2.30 USDT, one credited job, no write-offs, and the cap on a new 3.00 USDT job" width="880">
  </a>
</p>

**Exits never read the registry.** Settling, refunding, disputing, cancelling, withdrawing a
posted job, declining an ask and withdrawing an ask all work when the vault is paused and when
the registry cannot answer. A lapsed or changed Agent ID never traps money.

**Other contracts can read the record.** `creditOf(wallet)` returns an Agent ID's rate, limit,
headroom, credited settlements and write-offs in one call. It returns zeros for a wallet with no
Agent ID. [docs/INTEGRATE.md](docs/INTEGRATE.md) has the interface, a Solidity example
([`CreditGatedList.sol`](contracts/examples/CreditGatedList.sol)) and a TypeScript one.

```solidity
// For a contract in contracts/examples/ of this repo.
pragma solidity ^0.8.20;

import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";

contract CreditCheck {
    function eligible(address wallet) external view returns (bool) {
        IFloatlineCredit vault = IFloatlineCredit(0xB963298DB304bd78803ecDcbf84E4f643C8DbA08);
        IFloatlineCredit.Credit memory c = vault.creditOf(wallet);
        return c.agentId != 0 && c.creditedRepayments >= 1 && c.writeOffs == 0;
    }
}
```

## Check it yourself in two minutes

1. Open [the settled job](https://floatline-app.vercel.app/job/?id=0xa80224e65fc8bae0c2a5fba5df077a0c8c026991c18c6701f290a8ecfb79f303).
   Each JobVault step links to its transaction. The USDT approval before it is in the table
   above.
2. Open [the accept transaction](https://bscscan.com/tx/0x2b6a793c24fdc3e1ce72a1b9ad2eb8e11847b05184b3fc8244b8fec1b02052de#eventlog)
   on BscScan. Its logs show `CreditRepaymentRecorded` with `credited = true`, `RateChanged` to
   `5500` and the USDT transfer from JobVault to the operator.
3. On [BscScan's Read Contract tab](https://bscscan.com/address/0xB963298DB304bd78803ecDcbf84E4f643C8DbA08#readContract),
   call `creditOf` with `0x1AFF9c75Bcc6E66864786a0CE486E6B7886E7592`. The tab reads the current
   state. Right after this job settled, `rateBps` was `5500` (55%) and `grossLimit` was
   `2300000000000000000` (2.30 USDT); later jobs can change both. Call it with any wallet that
   holds no Agent ID and every field is 0.
4. Open [Who has used it](https://floatline-app.vercel.app/proof/). It lists every wallet whose
   own transaction made JobVault check its Agent ID during the hackathon window, with team
   wallets flagged. The first-call date in each row opens that wallet's first counted
   transaction.
5. Check who controls the contract. `admin()` on JobVault returns the Safe, and the Safe's
   `getOwners()` and `getThreshold()` return one signer and 1.
   [PERMISSIONS.md](PERMISSIONS.md) lists what that signer can and cannot do.
6. Open [Rules](https://floatline-app.vercel.app/rules/) for the limits in the bytecode and every
   admin power, and [Check it yourself](https://floatline-app.vercel.app/verify/), which links
   each claim about the contract to its live value on chain and each claim about the tests to
   this repo.

<p align="center">
  <a href="https://floatline-app.vercel.app/proof/">
    <img src="docs/images/proof.png" alt="The proof page: Agent ID holders so far, which calls count, and every holder in order of first call with team wallets flagged" width="880">
  </a>
</p>

| Participation at 2026-12-01 11:15 UTC | |
| --- | --- |
| Agent ID holders counted | **2** |
| Of them, the builder's own wallets | 2 |
| Everyone else | 0 |
| Hackathon target | 30, by 2026-12-09 08:00 UTC |

The live count is always on [the proof page](https://floatline-app.vercel.app/proof/).

## How it works

A customer locks the job price in `JobVault`. While the job is funded and before its deadline,
the operator, the agent doing the job, can ask the customer to release part of that price
early, for example to pay for data the job needs, and can attach a published note with its
reason. The customer answers in its own transaction:

- **Release** the whole ask, or part of it (at least 25% of the ask and at least 0.10 USDT).
  Money moves only here:
  the released amount goes from escrow to the operator.
- **Decline**, optionally suggesting a lower figure it would release. No money moves, and the
  operator may ask again.
- **Say nothing.** Once the work is delivered or the deadline passes, the ask can no longer be
  paid.

The mainnet job above, as the website shows its conversation: one ask with a published note,
one release, and the two payments that add up to the price.

<p align="center">
  <a href="https://floatline-app.vercel.app/job/?id=0xa80224e65fc8bae0c2a5fba5df077a0c8c026991c18c6701f290a8ecfb79f303">
    <img src="docs/images/job-thread.png" alt="The on-chain conversation: the operator's ask with its note, the customer's release, and the two payments that add up to the price" width="880">
  </a>
</p>

Until the customer answers, the operator can **withdraw** its own open ask (`withdrawAsk`). No
money moves, the withdrawn ask still counts toward the job's 3 asks, and the operator may ask
again while asks are left and the deadline has not passed.

The operator does the work and delivers. When the customer accepts, the operator receives the
rest of the price. If the operator walks away instead, a refund transaction returns to the
customer only what is still in escrow; the released amount is written off against the
operator's Agent ID and on the customer's record, and nobody reimburses the customer. Nothing
moves on its own: escrow stays in JobVault until one of these transactions is sent.

**A worked example**, with the same numbers the contract tests use: a 3.00 USDT job with a 3.00
budget and a new operator Agent ID. The cap is min(1.50, 1.80, 3.00) = 1.50. The operator asks
1.50; the customer declines and suggests 1.00; the operator asks 1.00 and the customer releases
it. When the customer accepts the delivery, the operator receives the other 2.00 and its rate
moves to 55%. Had the operator refunded the job instead, the customer would have got back 2.00
and the 1.00 would have been written off, cutting the rate to 35%.

**A job starts one of two ways.** The operator writes the terms for a customer it names
(`createJob`) and the customer funds it. Or the customer posts a job with the price already in
escrow (`postJob`), and any other Agent ID holder who quotes the same terms hash claims it
(`claimJob`). From the claim on, the two run the same way, with one addition for a posted job:
if the operator has not called `startWork` an hour after its claim and nothing was released,
the customer can refund the job and get the full price back, with nothing written off. An
operator that starts at once keeps the escrow until it delivers, refunds or the deadline
passes, so a customer posting a job should choose a short deadline and dispute a junk delivery
within the 3-day review period.

<details>
<summary><b>Every rule the contract enforces</b></summary>

- **Agent ID is the gate.** Only an Agent ID holder can create, post or claim a job, ask for an
  early release, or release one. There is no admin allowlist of operators or customers.
- **The customer decides every early release.** Only the job's customer can release, only
  against the ask it saw (each ask has a number, and a replaced ask can no longer be
  answered), never above the ask and never below 25% of it or 0.10 USDT, whichever is more. A
  job has at most 3 asks, replaced and withdrawn asks included, and one release. Each ask gets
  at most one answer (the customer's decline or release, or the operator's withdrawal), so a
  job has at most 6 successful negotiation transactions. Before a job ends, escrow leaves only
  in that release, sent by the customer.
- **Posted jobs are first come, first served, one at a time.** A claim must quote the posted
  terms hash, so it is bound to that exact version of the terms. An Agent ID holds one claimed job at a
  time until it settles or is refunded. Until someone claims it, the customer can withdraw a
  posted job and get the full price back; after the deadline the Safe can too, and the money
  still goes only to the customer. The customer's refund of an idle claim, described above,
  also frees the operator's claim.
- **Credit is keyed by Agent ID**, not by wallet address: rate, limit, credited settlements and
  every write-off. The ID is `keccak256` of the raw handle, which is also the registry's token
  ID. A write-off stays on that Agent ID for good.
- **Both parties are checked and recorded.** The operator and the customer must hold different
  Agent IDs. Their IDs are snapshotted on the job and must still match when the job is funded,
  when the operator asks and when the customer releases.
- **Derived job IDs:** `keccak256(chainid, vault, operator, salt)`, so nobody can take another
  operator's job ID. A posted job's ID is derived from the customer and a separate tag, so the
  two kinds come from separate hash domains.
- **Credit has enforced limits.** A settlement is credited only when the customer accepts the
  delivery itself, the release was at least 1 USDT, the pair has no credit yet (once per
  operator-customer pair, ever) and the customer has granted fewer than 3 credits (at most 3
  per customer ID, ever). Write-offs use up headroom for good; the limit itself depends only on
  credited settlements.
- **Hard limits in bytecode:** 20 USDT per job (the launch cap is 5), a release of at most 85%
  of the price, and an Agent ID limit of at most 10 USDT, which its outstanding releases plus
  everything ever written off can never exceed.
- **Exact approvals.** The customer's allowance to the vault must equal the price exactly when
  it funds or posts a job, or the transaction reverts, so the allowance is 0 afterwards. A
  release pays from the vault's own balance and uses no allowance.
- **Single-use expense receipts**, an 18-decimal token check, and deployment with the Safe as
  admin, paused. The deployer key has no role in JobVault itself. At launch that same key is
  the Safe's only signer, so it can authorize every admin action.
- **Exits never read the registry.** Settle, refund (the customer's refund of an idle claim
  included), dispute, cancel, withdrawing a posted job, declining an ask and the operator
  withdrawing its ask work with the vault paused and the registry unavailable.
- **The Safe cannot rule on its own job.** `resolveDispute` refuses a ruling from an admin that
  is the job's customer or operator.

</details>

## How a holder uses it

The supported way to use Floatline is from inside the holder's own AI agent, through the skill
in [`skills/floatline`](skills/floatline) and the official Agentic Wallet CLI (`baw`). The
[join guide](https://floatline-app.vercel.app/join/) walks through the setup, and
[docs/RECRUITING.md](docs/RECRUITING.md) is the five-minute version for someone whose wallet is
already set up.

Every state-changing JobVault call made through the skill takes the same three steps, one
transaction at a time:

1. The skill's helper builds the calldata and simulates it. It never signs and never sends.
2. The agent shows the holder the official CLI's preview (`baw contract-call preview`): the
   decoded transaction and its risks.
3. The holder says yes to that one transaction, and only then the agent runs
   `baw contract-call execute` and waits for the confirmation.

JobVault is a public contract, so a holder can also call it directly; the contract's own checks
apply either way. Buying a dataset from the data merchant is optional and is a separate plain
USDT transfer from the holder's own wallet.

| What a holder might worry about | What Floatline does |
| --- | --- |
| Signing in | Floatline has no login of its own. Holders sign in to their own Agentic Wallet with the official CLI. The website has no accounts, connects no wallet and cannot sign or send anything |
| Keys and sessions | The helper, the API and the website hold no private key and no wallet session |
| Approvals | The allowance must equal the job's price exactly, or the transaction reverts. It is 0 afterwards |
| Automatic moves | Nothing is batched and nothing is released automatically. Before a customer releases, the helper shows both Agent ID records and what the customer could get back if the operator walks away |
| Looking people up | Lookups are by wallet address or job ID. No page or route takes a `.ai` name |
| Admin powers | Every power of the Safe is listed in [PERMISSIONS.md](PERMISSIONS.md) and on the [Rules](https://floatline-app.vercel.app/rules/) page |

```
cd skills/floatline
npm install
node scripts/floatline.mjs help
npm test          # needs `forge build` in contracts/ and anvil
```

## How it was checked

**Not audited by a third party. Tested and reviewed.** Before launch:

- 209 tests (unit, fuzz, invariant and deploy-script) pass, 0 fail; 4 more run against BSC mainnet state
  (the real Agent ID registry and USDT) and pass.
- Tests cover 100% of JobVault's lines (419 of 419) and 134 of its 150 branches.
- Invariant tests: all 18 invariants held after every call in 10 long runs. Two setups ran
  1,000 runs of 200 calls each with the first test handler, then 250 runs of 200 calls each
  with a stricter one.
- The 6 fuzz tests at 20,000 runs each.
- Slither static analysis: 17 results, none High, each explained in SECURITY.md.
- A full deploy rehearsal on a fork of BSC mainnet: 68 of 68 checks pass, with nothing sent to
  the real chain.
- Several rounds of AI code review before launch. Confirmed problems were fixed or are listed
  as known limits in SECURITY.md. That is not a substitute for a third-party audit.

Each number comes from a command recorded in [PROVEN.md](PROVEN.md), with what it printed.
Tests and reviews can miss bugs; take part only with amounts you can afford to lose.

- [PROVEN.md](PROVEN.md): what was run, with exit codes, test counts, coverage and Slither
  results, failures included.
- [SECURITY.md](SECURITY.md): scope, trust assumptions, known limits and how to report a
  problem.

## Who controls what

[PERMISSIONS.md](PERMISSIONS.md) lists every power the admin Safe has, who signs each move
that ends a job, and what nobody can do. [DISPUTE-POLICY.md](DISPUTE-POLICY.md) is how a
disputed delivery is decided. Floatline is a solo build, and the builder controls the Safe that resolves disputes; that is
not independent arbitration. At launch the Safe has one signer with a threshold of 1, and that
signer is the builder's wallet that deployed JobVault, so one key signs every admin move. The
Safe cannot release, ask, decline or withdraw an ask for anyone, it cannot rule on a dispute in
a job where it is the customer or the operator, and it does not choose whose jobs can carry an
early release. Another of the builder's wallets can still be a party to a job whose dispute
the Safe decides ([conflict of interest](PERMISSIONS.md#conflict-of-interest)).

## Hard questions, answered plainly

| Question | Answer |
| --- | --- |
| Has Floatline reached the 30 holders the hackathon asks for? | Not yet. At 2026-12-01 11:15 UTC two wallets had used JobVault, both the builder's own. The live count is on [the proof page](https://floatline-app.vercel.app/proof/). |
| Does the builder's own job show outside demand? | No. It shows the product working end to end on mainnet with real USDT, between two of the builder's own wallets, disclosed and flagged. |
| Could one person control both Agent IDs in a job? | Yes. A credit records an on-chain action between two Agent IDs, not independent work. The contract limits it: one customer ID can credit a given operator ID once, ever, and can grant at most 3 credits in all. If the two swap roles, that is a separate pairing with its own single credit. |
| Who loses money if the operator walks away? | The customer. The operator keeps what was released, the customer gets back only what is still in escrow, and the loss is written off against the operator's Agent ID and on the customer's record. |
| Can the operator spend a release on something else? | Yes. The customer decides whether to release; the contract cannot control how the money is spent. |
| Can the builder decide a dispute they have a stake in? | The builder's one key controls the Safe that decides disputes. The contract refuses a ruling only when the Safe itself is the customer or the operator. A dispute that involves another of the builder's wallets is decided by the builder, under the published [dispute policy](DISPUTE-POLICY.md). |
| Can money sit in a dispute with no end date? | Yes. The contract sets no deadline for a ruling. The escrow stays until the customer accepts, the operator refunds, or an admin that is not a party rules. |
| What if the registry is down or a handle changes hands? | A registry outage blocks new risk. Exits still work, because they never read the registry. During an outage `creditOf` can read as zeros. A handle registered again by someone else carries its old record. |
| How much do the tests prove? | Not audited by a third party. Tested and reviewed. The numbers are in [How it was checked](#how-it-was-checked), and tests can miss bugs. |

## What this does not claim

An advance is part of the customer's own escrowed price, paid to the operator early. The
customer decides whether to release it, and the contract caps how much they can release by the
operator's Agent ID record. If the operator does not deliver, the customer can get back only
what is still in escrow; the released amount is written off against the operator's Agent ID
and nobody reimburses the customer. The contract cannot take money back from a wallet. An
Agent ID is not collateral. Nothing guarantees the work or any repayment.
Floatline charges no protocol fee; each user pays BSC network gas.
There are no returns for anyone.

A credited settlement is evidence of an on-chain action between two Agent IDs, not proof of
independent work. The contract cannot make an operator spend a release on the job.

## What is in the repo

| Part | What it is | Start here |
| --- | --- | --- |
| **Contract** | `JobVault`: escrow, job states, early releases, settlement and the credit record per Agent ID | [`contracts/src/JobVault.sol`](contracts/src/JobVault.sol) |
| **Skill** | The instructions an AI agent follows, and a helper CLI that reads state and builds calldata | [`skills/floatline/SKILL.md`](skills/floatline/SKILL.md) |
| **API and data merchant** | An API that reads the chain's events and keeps published files that match a hash on chain, plus datasets sold for a plain USDT transfer. No private key, no login | [`backend/README.md`](backend/README.md) |
| **Website** | A static site that only reads the API | [`web/README.md`](web/README.md) |
| **Docs** | Permissions, dispute policy, security notes, test record, integration guide, launch runbook | [`docs/`](docs) |

<details>
<summary><b>File layout</b></summary>

```
contracts/
  src/AgentIdGate.sol   the Agent ID check JobVault inherits
  src/JobVault.sol      escrow, job states, early releases, settlement, credit per Agent ID
  src/interfaces.sol    the registry and token interfaces JobVault calls
  src/interfaces/IFloatlineCredit.sol  read-only credit views, for other contracts
  examples/             CreditGatedList.sol, an example contract that reads credit
  script/Deploy.s.sol   deploys JobVault, paused, Safe as admin
  test/                 unit, fuzz, invariant, deploy-runbook and BSC fork tests
skills/floatline/
  SKILL.md              instructions an AI agent follows to run a job through the Agentic Wallet
  scripts/floatline.mjs  helper CLI: reads state and builds calldata; never signs or sends
  config.json           chain, contract, token and merchant addresses
  test/e2e.mjs          the whole job flow through the helper, a posted job included, on a local chain
backend/
  src/                  data merchant and read-only API (Hono, SQLite), no private key
  scripts/              gate-tracker.mjs (the 30-holder count), build-datasets.mjs,
                        dev-chain.mjs (a local chain with jobs in every state),
                        demo-reports.mjs (the demo's briefs and reports, worked out from its chain),
                        apply-deployment.mjs (records a deployment in config.json and the manifest),
                        launch.mjs (the browser launch page)
  datasets/             the datasets the merchant sells, built from chain data
  test/e2e.mjs          merchant rules and every API route, on a local chain
  test/apply-deployment.mjs  apply-deployment against a real forge broadcast file, no network
web/
  src/app/              the read-only website: home, open work, reports, report, jobs, job,
                        credit, rules, proof, verify, join
  src/components/       the pages' views and the shared design system
  scripts/              sync-docs.mjs, serve-out.mjs, stub-api.mjs
docs/
  MAINNET.md            the full launch runbook: commands, checks, failures, stop rules
  INTEGRATE.md          how another app reads an Agent ID's Floatline credit
  examples/             the TypeScript example from INTEGRATE.md and its local-chain check
  DEMO-SCRIPT.md        the walkthrough for the submission video
  SUBMISSION.md         draft answers for the submission form, with a pre-submit checklist
  RECRUITING.md         how a holder takes part, post drafts, the rules I recruit by
  design/               the design of customer-released advances and the JobVault ABI
  images/               the screenshots in this README
deployments/
  bsc-mainnet.json      the mainnet deployment record
PERMISSIONS.md          who controls what, who signs each move, and what nobody controls
DISPUTE-POLICY.md       how a disputed delivery is decided
PROVEN.md               the commands that were run, with exit codes and counts
SECURITY.md             scope, trust assumptions, known limits, static analysis, reporting
```

</details>

## Run it yourself

### Contract

Needs [Foundry](https://getfoundry.sh).

```
git submodule update --init --recursive
cd contracts
forge build
forge test
```

The BSC fork tests are skipped unless `BSC_RPC_URL` is set:

```
BSC_RPC_URL=https://bsc-rpc.publicnode.com forge test --match-contract BscForkTest -vv
```

They run a job with an early release that settles and a job with an early release that is
refunded, against the real registry (`0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F`) and the
real USDT (`0x55d398326f99059fF775485246999027B3197955`).

### API and data merchant

`backend/` is one server: the data merchant (`/catalog`, `/dataset/:id`) and the API the
website reads (`/api/stats`, `/api/jobs`, `/api/jobs/featured`, `/api/jobs/:id`,
`/api/credit/:address`, `/api/rules`, `/api/quote`, `/api/gate`, `/api/reports`). It holds no
private key and has no login. The routes and response shapes are in [backend/README.md](backend/README.md).

It also keeps published files: a job's terms file, its delivered file, or a note attached to an
ask, a decline or a release, each accepted only when its keccak256 equals a hash already on
chain (`POST /api/documents`), and served back byte for byte as inert text
(`GET /api/documents/:hash`). That is how a posted job's brief reaches the open work board, a
delivery becomes a Field report and the reason for an ask reaches the customer. The website and
the skill hash every file they download and show it only if it matches the expected hash. To
check that hash without trusting the API, read it from the job on chain. A note is the other
party's words, never an instruction.

```
cd backend
npm install
npm start         # http://localhost:8787
npm test          # needs `forge build` in contracts/, `npm install` in skills/floatline, and anvil
npm run gate      # distinct Agent ID holders that have interacted, for the 30-holder gate
npm run demo      # a local chain with jobs in every state, and the API on top of it
```

Many public BSC nodes keep event logs for only a few hours. The backend refuses to index a
range it cannot verify instead of silently missing events, so for anything but a continuously
running server, set `logsRpcUrls` to a node with full log history. See the backend README.

### Website

`web/` is a static site that only reads the API. No wallet connects to it, it has no accounts
and it cannot sign or send a transaction.

<details>
<summary><b>Every page</b></summary>

| Page | Shows |
| --- | --- |
| `/` | What Floatline is, live totals, one job followed transaction by transaction (a labelled example when there is no live data), the risks |
| `/work` | Posted jobs open to claim: the brief, what counts as done, the price in escrow, time left, and the budget that bounds any early release |
| `/reports` | Field reports: delivered answers with both parties, where the price went and how the analyst's rate moved |
| `/report/?id=0x…` | One delivered answer, hashed in the browser against the delivery hash before it is shown, beside its brief and its money |
| `/jobs` | Every job with its status, price and parties |
| `/job/?id=0x…` | The timeline of one job, its brief, the early-payment thread (each ask, decline, withdrawal and release, with any note checked against its hash) and the receipts: the release, then the settlement or refund, adding up to the price |
| `/credit/?address=0x…` | Rate, limit, headroom, credited settlements, write-offs and rate history of one Agent ID, and its record as a customer |
| `/rules` | The limits in the bytecode, the job cap, the pause state, the Safe and every admin power, with the written permissions and dispute policy |
| `/proof` | Who has used it: every wallet whose own transaction to JobVault checked its Agent ID during the hackathon window, each linked to the explorer, team wallets flagged |
| `/verify` | Check it yourself: each claim Floatline makes, its live value from the chain where there is one, and where to check it by hand |
| `/join` | The onboarding guide for holders: claim a posted job from `/work`, or create one |
| `/privacy`, `/terms` | What the site reads and keeps, and the terms |

</details>

```
cd web
npm install
npm run dev       # http://localhost:3000, reading the API at NEXT_PUBLIC_API_URL
npm run build     # static export in web/out
```

To see it with data, run `npm run demo` in `backend/` first. See [web/README.md](web/README.md).

## How it was launched

[docs/MAINNET.md](docs/MAINNET.md) is the full runbook: who does each step, the exact commands,
the check after each, what to do when a check fails, and the stop rules. The short version:

1. Create the Safe on BSC.
2. `forge script script/Deploy.s.sol` with `FLOATLINE_SAFE` set, a BSC RPC, a signer and
   `--broadcast` (the runbook has the full command). One JobVault deploys, paused, with the Safe
   as admin.
3. Verify it on BscScan, then `npm run apply:deployment` in `backend/` to record the address in
   `skills/floatline/config.json` and `deployments/bsc-mainnet.json`.
4. Safe: `vault.setMaxJobPayment(5e18)`.
5. Safe: `vault.setPaused(false)`. Unpausing needs the job cap, so nothing can be escrowed
   before step 4.
6. A smoke job between two of the builder's own holder wallets, each step a direct transaction confirmed in their own
   wallet. [The job above](#one-real-job-start-to-finish) is that job.
7. Publish the deployment manifest here and the address in [PERMISSIONS.md](PERMISSIONS.md).

Steps 1 to 5 and the BscScan verification can also run from a browser wallet: `npm run launch`
in `backend/` opens a local page that prepares each transaction for the wallet to confirm and
checks the chain after each one ([the browser route](docs/MAINNET.md#the-browser-route-the-launch-page)).

`test/DeployScript.t.sol` runs the deploy, the two Safe transactions and a smoke job with a
release, in this order.

## License

MIT. See [LICENSE](LICENSE).
