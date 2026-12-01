# Reading Floatline credit from another app

Floatline keeps a credit record for every Agent ID that has taken a job as the operator, and a
smaller record for every Agent ID that has been a customer. Any contract or app can read it.
Reading needs no permission. Nothing in this document writes to Floatline.

Floatline is one contract, `JobVault`, and the record lives there. It is deployed on BSC
mainnet (chain 56) at `0xB963298DB304bd78803ecDcbf84E4f643C8DbA08`, the address also in `skills/floatline/config.json` and
`deployments/bsc-mainnet.json`. The examples below run against a local chain; point them at
that address to read the live record.

## Where the record comes from

A customer escrows a job's price in JobVault. The operator can ask the customer to release part
of that price early, and can withdraw its own open ask before it is answered; the customer
releases all of the ask, part of it, or none, in its own transaction. The contract caps every
ask and every release by the operator's record:

```
cap = min(price × rateBps / 10000, headroom, the job's budget)
```

When a job with an early release settles, the release is covered by the settled job. When a
job with an early release is refunded, the released amount stays with the operator and is
written off on both records; the customer is not reimbursed. A job refunded with nothing
released writes nothing off: for example a posted job whose customer refunded it because the
operator had not called `startWork` an hour after claiming it. Some ABI names below say
"repayment" and "write-off". They are kept from an earlier version so the ABI did not change:
here a repayment is an early release covered by a settled job, and nothing is lent.

## What the numbers mean

Everything is keyed by Agent ID, not by wallet. The Agent ID is
`uint256(keccak256(bytes(handle)))` of the raw handle, which is also the registry's ERC-721
token ID. `creditOf(wallet)` looks the wallet's Agent ID up in the registry on every call, so
the record belongs to the ID, never to a wallet address. The live registry rejects transfers
of an Agent ID: on 30 Nov 2026, a `transferFrom`, `safeTransferFrom` or `approve` simulated
from a holder's own wallet reverted with `Soulbound()`.

`creditOf(wallet)` returns all of the following in one call. Amounts are USDT with 18 decimals.
Rates are basis points, where 10000 is 100%.

| Field | Meaning |
| --- | --- |
| `agentId` | The wallet's current Agent ID. 0 if it holds none, or if the registry did not answer. Every other field is then 0. |
| `rateBps` | The largest share of a job's price a customer can release early to this ID. Starts at 5000 (50%). +500 per credited settlement, up to 8500; then -1500 per penalty, a write-off of at least 1 USDT; never below 3000. Exactly: `max(3000, min(8500, 5000 + 500 × credited) - 1500 × penalties)`. |
| `grossLimit` | The most this ID can have released to it and not yet settled, counting everything it has lost. 1.8 USDT plus 0.5 per credited settlement, at most 10. A write-off does not lower it; it lowers `headroom` instead. |
| `headroom` | What can still be released early to this ID now: `grossLimit - outstanding - lostPrincipal`, never below 0. Lost amounts never come back. |
| `creditedRepayments` | Credited settlements. A settlement of a job with an early release is credited only if the customer accepted the delivery itself (not a finalize after 3 silent days, not a ruling by the Safe), the release was at least 1 USDT, this operator had no credit from this customer yet, and this customer had granted fewer than 3 credits. |
| `writeOffs` | Early releases to this ID, as the operator, on jobs that were then refunded, of any size: the operator refunded, the deadline passed undelivered and the customer or the Safe refunded, or a dispute was ruled a refund. |
| `outstanding` | Released early to this ID on jobs that have not ended. |
| `lostPrincipal` | Every released amount ever written off against this ID as the operator, of any size. |

Other views on the same contract:

| View | Meaning |
| --- | --- |
| `repaidJobs(id)` | Every settlement of a job that had an early release, credited or not. `repaidJobs - acceptedJobs` is the number that got no credit. |
| `acceptedJobs(id)` | Same as `creditedRepayments`. |
| `penaltyJobs(id)` | Write-offs of at least 1 USDT. The only write-off count the rate uses. On JobVault, not in the interface. |
| `writtenOffJobs(id)`, `writtenOffPrincipal(id)`, `idOutstanding(id)` | Same as `writeOffs`, `lostPrincipal`, `outstanding`. |
| `settledJobs(id)` | Every settlement of this ID's jobs as the operator, with or without an early release. On JobVault, not in the interface. |
| `customerSideWriteOffJobs(id)`, `customerSideWriteOffPrincipal(id)` | Write-offs on jobs where this ID was the customer: amounts it released early to an operator whose job was then refunded. They do not change the ID's rate or limit; they are recorded so a reader can see them. |
| `creditsGranted(id)` | Credits this ID has granted as a customer, at most 3. On JobVault, not in the interface. |
| `pairCredited(operatorId, customerId)` | 1 if this customer has already credited this operator, else 0. On JobVault, not in the interface. |
| `advanceRate(id)`, `idLimit(id)`, `idHeadroom(id)` | `rateBps`, `grossLimit`, `headroom` for an ID you already know. |
| `agentIdOf(wallet)` | The wallet's Agent ID, or 0. |
| `releasable(jobId)` | For one job: the cap right now and its three terms, the range a release of the open ask may take, and why an ask or a release is not possible, if it is not (after a decline or a withdrawal, `releaseBlocker` is 8, no open ask, unless an earlier code applies). Never reverts. On JobVault, not in the interface. |
| `claimedAt(jobId)` | When a posted job was claimed; 0 for an unclaimed or directly created job. From `claimedAt + CLAIM_START_GRACE` (1 hour) the customer can refund a claimed job the operator has not started, if nothing was released. On JobVault, not in the interface. |

## Before you rely on it

- **It is a pilot signal.** The bytecode limits a job to 20 USDT (the launch cap is 5), one
  early release to 85% of the price, and an Agent ID's limit to 10 USDT. A record built under
  those limits says little about larger amounts.
- **It is not collateral.** Nothing is locked against an Agent ID. Reading a good record does
  not give you any claim on anyone.
- **Nothing guarantees the work or any repayment.** An operator can take an early release and
  refund the job. The customer then gets back only what is still in escrow, the released amount
  is written off, and nobody reimburses the customer. Past settlements do not promise future
  ones.
- **A credit is evidence of an on-chain action between two Agent IDs, not proof of independent
  work.** The contract enforces these limits: one credit per operator-customer pair, ever; at
  most 3 credits granted by one customer ID, ever; a credit needs the customer's own acceptance
  and an early release of at least 1 USDT; and an Agent ID's outstanding releases plus its
  losses never go above its limit, at most 10 USDT. Two Agent IDs controlled by one person can
  still produce a credit within those limits. Each `CreditRepaymentRecorded` event names the
  operator's and the customer's Agent IDs, so you can see who granted each credit.
- **The team's Safe has a role.** It decides disputes, except on a job where it is itself the
  customer or the operator, which the contract refuses. A dispute ruled as a refund writes off
  any early release, and a ruling to settle never gives credit. The Safe cannot release, ask,
  decline or withdraw an ask for anyone, and it cannot edit or erase any credit record. Its
  powers are listed in [PERMISSIONS.md](../PERMISSIONS.md).
- **Identity comes from the registry.** Floatline trusts the Agent ID registry's
  one-ID-per-account rule. If the registry cannot answer, `creditOf` reads as "no Agent ID"
  rather than reverting, so a gate built on it fails closed. If a handle lapses and someone
  else registers it later, the new holder has the same Agent ID and with it the old record.
- **Read it when it matters.** Credit changes after every settlement or write-off. A check
  made once can go stale.

## In Solidity

Import the read-only interface. JobVault has every function in it, with the same names,
arguments and return types, so it can be pointed at the deployed JobVault as is. From
`contracts/src/interfaces/IFloatlineCredit.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IFloatlineCredit — read-only credit views of a deployed JobVault
/// @notice Every function here is an existing public view of JobVault, with the same name,
///         arguments and return types, so this interface can be pointed at the deployed vault
///         as is. It adds nothing to JobVault and JobVault does not inherit it.
/// @dev Amounts are 18-decimal USDT. Rates are basis points (10000 = 100%). Credit is keyed
///      by Agent ID, which is uint256(keccak256(bytes(handle))) and also the registry's token
///      ID. An account with no Agent ID reads as agentId 0 with every field 0.
///      The names keep their original ABI: a "repayment" here is an early release covered by
///      a settled job, and a "write-off" is an early release on a job that was refunded.
///      Credit is a pilot signal from early releases customers chose to make. It is not
///      collateral and it says nothing certain about future repayment.
interface IFloatlineCredit {
    /// Field order and types match JobVault.Credit exactly; the ABI depends on it.
    struct Credit {
        uint256 agentId;            // 0 if the account holds no Agent ID
        uint16 rateBps;             // advance rate, 3000..8500
        uint256 grossLimit;         // limit on released amounts, before usage
        uint256 headroom;           // grossLimit - outstanding - lostPrincipal, floored at 0
        uint32 creditedRepayments;  // credited settlements (see acceptedJobs)
        uint32 writeOffs;           // write-offs, any size, against this ID as the operator
        uint256 outstanding;        // released early on this ID's jobs that have not ended
        uint256 lostPrincipal;      // lifetime released amounts written off, any size
    }

    /// The account's Agent ID, or 0 if it holds none or the registry cannot answer.
    function agentIdOf(address account) external view returns (uint256);

    /// All of the account's credit fields in one call, looked up through its current Agent ID.
    function creditOf(address account) external view returns (Credit memory);

    /// max(3000, min(8500, 5000 + 500 * credited) - 1500 * penalties), saturating. A penalty is
    /// a write-off of at least 1 USDT (JobVault.penaltyJobs); smaller write-offs do not move it.
    function advanceRate(uint256 agentId) external view returns (uint16);

    /// min(10, 1.8 + 0.5 * credited) USDT.
    function idLimit(uint256 agentId) external view returns (uint256);

    /// idLimit - outstanding releases - lifetime written-off releases, floored at 0.
    function idHeadroom(uint256 agentId) external view returns (uint256);

    /// Credited settlements: the customer accepted, the release was at least 1 USDT, once per
    /// operator-customer pair, and at most 3 per customer ID.
    function acceptedJobs(uint256 agentId) external view returns (uint32);

    /// Every settlement of a job with an early release, credited or not.
    function repaidJobs(uint256 agentId) external view returns (uint32);

    /// Write-offs, any size, against this ID as the operator.
    function writtenOffJobs(uint256 agentId) external view returns (uint32);

    /// Lifetime released amounts written off against this ID as the operator, any size.
    function writtenOffPrincipal(uint256 agentId) external view returns (uint256);

    /// Amounts released early to this ID on jobs that have not ended.
    function idOutstanding(uint256 agentId) external view returns (uint256);

    /// Write-offs, any size, on jobs where this ID was the customer.
    function customerSideWriteOffJobs(uint256 agentId) external view returns (uint32);

    /// Released amounts written off on jobs where this ID was the customer.
    function customerSideWriteOffPrincipal(uint256 agentId) external view returns (uint256);
}
```

An example consumer that lets an Agent ID join a list only if it has at least one credited
settlement and has never had a write-off. Its policy is "never had a write-off", so it checks
`lostPrincipal == 0`: every written-off amount counts, however small, including one under
1 USDT that did not lower the rate. From `contracts/examples/CreditGatedList.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";

/// @title CreditGatedList — EXAMPLE ONLY, not part of Floatline and not deployed
/// @notice Shows how another contract can read Floatline credit from the deployed JobVault,
///         through IFloatlineCredit. An account may join this list only if it holds an Agent
///         ID, has at least `minRepayments` credited settlements, and has never had a write-off
///         of any size against it as an operator.
/// @dev `floatline` is the JobVault address. The policy is "never had a write-off", so the
///      check is lostPrincipal == 0: every written-off amount, however small, counts. The check
///      is made once, at join time. Credit can change later, so a real consumer that cares
///      about the present state should call `eligible` again when it matters.
contract CreditGatedList {
    IFloatlineCredit public immutable floatline;
    uint32 public immutable minRepayments;

    mapping(uint256 agentId => bool) public joined;

    error NoAgentId();
    error NotEnoughRepayments(uint32 have, uint32 need);
    error HasWriteOff(uint256 lostPrincipal);
    error AlreadyJoined();

    event Joined(address indexed account, uint256 indexed agentId);

    constructor(IFloatlineCredit floatline_, uint32 minRepayments_) {
        floatline = floatline_;
        minRepayments = minRepayments_;
    }

    /// Reverts with the reason the account does not qualify; returns its Agent ID if it does.
    function eligible(address account) public view returns (uint256 agentId) {
        IFloatlineCredit.Credit memory c = floatline.creditOf(account);
        if (c.agentId == 0) revert NoAgentId();
        if (c.creditedRepayments < minRepayments) revert NotEnoughRepayments(c.creditedRepayments, minRepayments);
        if (c.lostPrincipal != 0) revert HasWriteOff(c.lostPrincipal);
        return c.agentId;
    }

    /// One entry per Agent ID, so the same Agent ID never joins twice.
    function join() external {
        uint256 agentId = eligible(msg.sender);
        if (joined[agentId]) revert AlreadyJoined();
        joined[agentId] = true;
        emit Joined(msg.sender, agentId);
    }
}
```

Both files are compiled by `forge build`. `contracts/test/Integration.t.sol` runs them against
the real JobVault from the shared test fixture. It checks that every function in the interface
answers on a plain JobVault, that `creditOf` decodes to the same bytes as JobVault's own
struct, and that the example:

- refuses a wallet with no Agent ID, a new holder, a holder whose only settlement got no
  credit, a holder with a write-off, and anyone while the registry is down;
- accepts a holder with one credited settlement, once per Agent ID;
- keys the join and the write-off by Agent ID, not wallet: when the test registry puts the
  same ID in a new wallet, that wallet can neither join again nor leave the write-off behind.
  The live registry rejects transfers, so this guards the example rather than describing
  something holders can do.

`contracts/test/Smoke.t.sol` also shows the example refusing an operator whose only write-off
was one base unit under 1 USDT, which did not lower its rate.

```
cd contracts
forge test --match-contract IntegrationTest
```

## In TypeScript with viem

From `docs/examples/read-credit.ts`:

```ts
// Read one wallet's Floatline credit with viem. This file is quoted in docs/INTEGRATE.md and
// checked by check.ts against a local chain running the real JobVault.
import { createPublicClient, formatUnits, http, parseAbi, type Address, type PublicClient } from 'viem';
import { bsc } from 'viem/chains';

// The read-only views from contracts/src/interfaces/IFloatlineCredit.sol. JobVault has all of
// them, so `vault` below is the JobVault address.
export const floatlineCreditAbi = parseAbi([
  'struct Credit { uint256 agentId; uint16 rateBps; uint256 grossLimit; uint256 headroom; uint32 creditedRepayments; uint32 writeOffs; uint256 outstanding; uint256 lostPrincipal; }',
  'function creditOf(address account) view returns (Credit)',
  'function repaidJobs(uint256 agentId) view returns (uint32)',
  'function customerSideWriteOffJobs(uint256 agentId) view returns (uint32)',
]);

// The ABI names "repayment" and "write-off" are kept from an earlier version. Here a repayment
// is an early release covered by a settled job, and a write-off is an early release on a job
// that was then refunded.
export type FloatlineCredit = {
  agentId: bigint; // 0n when the wallet holds no Agent ID
  ratePercent: number; // the most a customer can release early on this ID's job, as a share of the price
  limitUsdt: string; // outstanding plus lost never goes above this; it never falls
  headroomUsdt: string; // what can still be released early to this ID now
  creditedRepayments: number; // settlements that passed the credit rules
  allRepayments: number; // settled jobs that had an early release, credited or not
  writeOffs: number; // early releases to this ID on jobs that were then refunded, any size
  outstandingUsdt: string; // released early to this ID on jobs that have not ended
  lostUsdt: string; // every released amount written off against this ID, any size
  lostPrincipal: bigint; // the same in base units, for exact checks
  customerSideWriteOffs: number; // write-offs on jobs where this ID was the customer
};

export function bscClient(rpcUrl: string): PublicClient {
  return createPublicClient({ chain: bsc, transport: http(rpcUrl) });
}

export async function readCredit(client: PublicClient, vault: Address, wallet: Address): Promise<FloatlineCredit> {
  const c = await client.readContract({ address: vault, abi: floatlineCreditAbi, functionName: 'creditOf', args: [wallet] });
  const [allRepayments, customerSideWriteOffs] =
    c.agentId === 0n
      ? [0, 0]
      : await Promise.all([
          client.readContract({ address: vault, abi: floatlineCreditAbi, functionName: 'repaidJobs', args: [c.agentId] }),
          client.readContract({ address: vault, abi: floatlineCreditAbi, functionName: 'customerSideWriteOffJobs', args: [c.agentId] }),
        ]);
  const usdt = (v: bigint) => formatUnits(v, 18); // BSC USDT has 18 decimals
  return {
    agentId: c.agentId,
    ratePercent: c.rateBps / 100,
    limitUsdt: usdt(c.grossLimit),
    headroomUsdt: usdt(c.headroom),
    creditedRepayments: c.creditedRepayments,
    allRepayments,
    writeOffs: c.writeOffs,
    outstandingUsdt: usdt(c.outstanding),
    lostUsdt: usdt(c.lostPrincipal),
    lostPrincipal: c.lostPrincipal,
    customerSideWriteOffs,
  };
}

// The same bar as contracts/examples/CreditGatedList.sol. Its policy is "never had a write-off",
// so it checks lostPrincipal == 0: every written-off amount counts, however small, including
// one under 1 USDT that did not lower the rate.
export function meetsExampleBar(c: FloatlineCredit, minRepayments: number): boolean {
  return c.agentId !== 0n && c.creditedRepayments >= minRepayments && c.lostPrincipal === 0n;
}
```

On BSC, after deployment, pass `bscClient(rpcUrl)`, the JobVault address and the wallet to
`readCredit`.

`docs/examples/check.ts` type-checks this file and runs it against a local anvil chain with the
real JobVault, a mock registry and mock USDT. It deploys the one contract paused, then sets the
job cap and unpauses it, the two Safe transactions of the launch runbook. Every early release
in the check is asked for by the operator and released by the customer in separate
transactions. It reads:

- a wallet with no Agent ID;
- a new holder (rate 50%, limit 1.8);
- the same holder after its customer released 1.50 early and accepted the delivery (rate 55%,
  limit 2.3, one credited settlement);
- the same holder after a second customer released 1.65 and the operator refunded the job
  (rate 40%, one write-off, 1.65 lost, headroom 0.65), and that customer's side of the record;
- a second operator after a write-off of 0.60, under 1 USDT (rate still 50%, one write-off,
  headroom 1.2, and the example's bar refuses it).

It also checks that each funding left the customer's allowance at 0, and what the operator and
the refunded customer hold afterwards.

```
cd contracts && forge build
cd ../docs/examples
npm install
npm run check        # starts anvil on port 8555; set ANVIL_PORT to change it
```

`bscClient` is type-checked but not called by the check, because nothing is deployed on BSC
yet.
