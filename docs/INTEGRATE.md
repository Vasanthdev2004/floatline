# Reading Floatline credit from another app

Floatline keeps a credit record for every Agent ID that has borrowed from its pool. Any
contract or app can read that record. Reading needs no permission. Nothing in
this document writes to Floatline.

Floatline is not deployed yet. When it is, the FloatPool address will be in
`skills/floatline/config.json` and in the README. Until then, the examples below run against a
local chain.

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
| `rateBps` | The share of a job's price this ID can draw as an advance. Starts at 5000 (50%). +500 per credited repayment, -1500 per write-off, kept between 3000 and 8500. |
| `grossLimit` | The most this ID can have borrowed at once, before losses. 1.8 USDT plus 0.5 per credited repayment, at most 10. A write-off does not lower it; it lowers `headroom` instead. |
| `headroom` | What the ID can still borrow now: `grossLimit - outstanding - lostPrincipal`, never below 0. Lost principal never comes back. |
| `creditedRepayments` | Repaid advances that earned credit. A repayment earns credit only if the customer explicitly accepted the delivery, the advance was at least 1 USDT, and this operator had not already been credited for a job with the same customer. |
| `writeOffs` | Advances this ID drew as the operator and did not repay. This happens when a job with an open advance ends in a refund: the operator refunded it, the deadline passed undelivered, or a dispute was resolved as a refund. |
| `outstanding` | Advance principal this ID has open right now. |
| `lostPrincipal` | Total principal ever written off against this ID as the operator. |

Other views on the same contract, by Agent ID:

| View | Meaning |
| --- | --- |
| `repaidJobs(id)` | Every repayment, credited or not. `repaidJobs - acceptedJobs` is the number that earned no credit. |
| `acceptedJobs(id)` | Same as `creditedRepayments`. |
| `writtenOffJobs(id)`, `writtenOffPrincipal(id)`, `idOutstanding(id)` | Same as `writeOffs`, `lostPrincipal`, `outstanding`. |
| `customerSideWriteOffJobs(id)`, `customerSideWriteOffPrincipal(id)` | Write-offs on jobs where this ID was the customer. They do not change the ID's rate or limit; they are recorded so a reader can see them. |
| `advanceRate(id)`, `idLimit(id)`, `idHeadroom(id)` | `rateBps`, `grossLimit`, `headroom` for an ID you already know. |
| `agentIdOf(wallet)` | The wallet's Agent ID, or 0. |

## Before you rely on it

- **It is a pilot signal.** The pool is small and funded only by the team. The bytecode caps
  lifetime exposure at 100 USDT, one advance at 10 USDT and one job at 20 USDT. A record built
  under those limits says little about larger amounts.
- **It is not collateral.** Nothing is locked against an Agent ID. Reading a good record does
  not give you any claim on anyone.
- **Repayment is not guaranteed.** An operator can refund a job and keep the advance. The pool
  takes that loss and the write-off is recorded. Past repayments do not promise future ones.
- **The team shapes the record.** The team funds the pool. During the pilot only jobs for
  customers the team's Safe has approved can draw advances, and the team supplies those
  customers. The team's Safe also decides disputes, and a dispute resolved as a refund writes
  off any open advance. So today a credited repayment means "a team-approved customer accepted
  this work". The Safe's powers are listed in [PERMISSIONS.md](../PERMISSIONS.md); it cannot
  edit or erase any credit record.
- **Identity comes from the registry.** Floatline trusts the Agent ID registry's
  one-ID-per-account rule. If the registry cannot answer, `creditOf` reads as "no Agent ID"
  rather than reverting, so a gate built on it fails closed.
- **Read it when it matters.** Credit changes after every settlement or write-off. A check
  made once can go stale.

## In Solidity

Import the read-only interface. It matches FloatPool's existing public views, so it can be
pointed at the deployed pool as is. From `contracts/src/interfaces/IFloatlineCredit.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IFloatlineCredit — read-only credit views of a deployed FloatPool
/// @notice Every function here is an existing public view of FloatPool, with the same name,
///         arguments and return types, so this interface can be pointed at the deployed pool
///         as is. It adds nothing to FloatPool and FloatPool does not inherit it.
/// @dev Amounts are 18-decimal USDT. Rates are basis points (10000 = 100%). Credit is keyed
///      by Agent ID, which is uint256(keccak256(bytes(handle))) and also the registry's token
///      ID. An account with no Agent ID reads as agentId 0 with every field 0.
///      Credit is a pilot signal from a small team-funded pool. It is not collateral and it
///      says nothing certain about future repayment.
interface IFloatlineCredit {
    /// Field order and types match FloatPool.Credit exactly; the ABI depends on it.
    struct Credit {
        uint256 agentId;            // 0 if the account holds no Agent ID
        uint16 rateBps;             // advance rate, 3000..8500
        uint256 grossLimit;         // borrowing limit before usage
        uint256 headroom;           // grossLimit - outstanding - lostPrincipal, floored at 0
        uint32 creditedRepayments;  // repayments that earned credit
        uint32 writeOffs;           // advances written off as this ID's loss
        uint256 outstanding;        // open advance principal
        uint256 lostPrincipal;      // lifetime principal written off
    }

    /// The account's Agent ID, or 0 if it holds none or the registry cannot answer.
    function agentIdOf(address account) external view returns (uint256);

    /// All of the account's credit fields in one call, looked up through its current Agent ID.
    function creditOf(address account) external view returns (Credit memory);

    /// clamp(5000 + 500 * credited - 1500 * writeOffs, 3000, 8500).
    function advanceRate(uint256 agentId) external view returns (uint16);

    /// min(10, 1.8 + 0.5 * credited) USDT.
    function idLimit(uint256 agentId) external view returns (uint256);

    /// idLimit - open principal - lifetime written-off principal, floored at 0.
    function idHeadroom(uint256 agentId) external view returns (uint256);

    /// Repayments that earned credit (customer accepted, principal >= 1 USDT, first per pair).
    function acceptedJobs(uint256 agentId) external view returns (uint32);

    /// Every repayment, credited or not.
    function repaidJobs(uint256 agentId) external view returns (uint32);

    /// Advances written off against this ID as the operator.
    function writtenOffJobs(uint256 agentId) external view returns (uint32);

    /// Lifetime principal written off against this ID as the operator.
    function writtenOffPrincipal(uint256 agentId) external view returns (uint256);

    /// Open advance principal of this ID.
    function idOutstanding(uint256 agentId) external view returns (uint256);

    /// Write-offs on jobs where this ID was the customer.
    function customerSideWriteOffJobs(uint256 agentId) external view returns (uint32);

    /// Principal written off on jobs where this ID was the customer.
    function customerSideWriteOffPrincipal(uint256 agentId) external view returns (uint256);
}
```

An example consumer that lets an Agent ID join a list only if it has at least one credited
repayment and no write-offs. From `contracts/examples/CreditGatedList.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IFloatlineCredit} from "../src/interfaces/IFloatlineCredit.sol";

/// @title CreditGatedList — EXAMPLE ONLY, not part of Floatline and not deployed
/// @notice Shows how another contract can read Floatline credit. An account may join this
///         list only if it holds an Agent ID, has at least `minRepayments` credited
///         repayments, and has never had an advance written off.
/// @dev The check is made once, at join time. Credit can change later, so a real consumer
///      that cares about the present state should call `eligible` again when it matters.
contract CreditGatedList {
    IFloatlineCredit public immutable floatline;
    uint32 public immutable minRepayments;

    mapping(uint256 agentId => bool) public joined;

    error NoAgentId();
    error NotEnoughRepayments(uint32 have, uint32 need);
    error HasWriteOff(uint32 writeOffs);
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
        if (c.writeOffs != 0) revert HasWriteOff(c.writeOffs);
        return c.agentId;
    }

    /// One entry per Agent ID, so moving the ID to another wallet does not join twice.
    function join() external {
        uint256 agentId = eligible(msg.sender);
        if (joined[agentId]) revert AlreadyJoined();
        joined[agentId] = true;
        emit Joined(msg.sender, agentId);
    }
}
```

Both files are compiled by `forge build`. `contracts/test/Integration.t.sol` runs them against
the real FloatPool from the shared test fixture. It checks that every function in the interface
answers on a plain FloatPool, that `creditOf` decodes to the same bytes as FloatPool's own
struct, and that the example:

- refuses a wallet with no Agent ID, a new holder, a holder whose only repayment earned no
  credit, a holder with a write-off, and anyone while the registry is down;
- accepts a holder with one credited repayment, once per Agent ID;
- keys the join and the write-off by Agent ID, not wallet: when the test registry puts the
  same ID in a new wallet, that wallet can neither join again nor leave the write-off behind.
  The live registry rejects transfers, so this guards the example rather than describing
  something holders can do.

```
cd contracts
forge test --match-contract IntegrationTest
```

## In TypeScript with viem

From `docs/examples/read-credit.ts`:

```ts
// Read one wallet's Floatline credit with viem. This file is quoted in docs/INTEGRATE.md and
// checked by check.ts against a local chain running the real FloatPool.
import { createPublicClient, formatUnits, http, parseAbi, type Address, type PublicClient } from 'viem';
import { bsc } from 'viem/chains';

// The read-only views from contracts/src/interfaces/IFloatlineCredit.sol.
export const floatlineCreditAbi = parseAbi([
  'struct Credit { uint256 agentId; uint16 rateBps; uint256 grossLimit; uint256 headroom; uint32 creditedRepayments; uint32 writeOffs; uint256 outstanding; uint256 lostPrincipal; }',
  'function creditOf(address account) view returns (Credit)',
  'function repaidJobs(uint256 agentId) view returns (uint32)',
  'function customerSideWriteOffJobs(uint256 agentId) view returns (uint32)',
]);

export type FloatlineCredit = {
  agentId: bigint; // 0n when the wallet holds no Agent ID
  ratePercent: number; // share of a job's price the ID can draw as an advance
  limitUsdt: string; // borrowing limit before usage
  headroomUsdt: string; // what it can still borrow now
  creditedRepayments: number;
  allRepayments: number;
  writeOffs: number; // advances it took and did not repay
  outstandingUsdt: string;
  lostUsdt: string;
  customerSideWriteOffs: number; // write-offs on jobs where it was the customer
};

export function bscClient(rpcUrl: string): PublicClient {
  return createPublicClient({ chain: bsc, transport: http(rpcUrl) });
}

export async function readCredit(client: PublicClient, pool: Address, wallet: Address): Promise<FloatlineCredit> {
  const c = await client.readContract({ address: pool, abi: floatlineCreditAbi, functionName: 'creditOf', args: [wallet] });
  const [allRepayments, customerSideWriteOffs] =
    c.agentId === 0n
      ? [0, 0]
      : await Promise.all([
          client.readContract({ address: pool, abi: floatlineCreditAbi, functionName: 'repaidJobs', args: [c.agentId] }),
          client.readContract({ address: pool, abi: floatlineCreditAbi, functionName: 'customerSideWriteOffJobs', args: [c.agentId] }),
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
    customerSideWriteOffs,
  };
}

// The same bar as contracts/examples/CreditGatedList.sol.
export function meetsExampleBar(c: FloatlineCredit, minRepayments: number): boolean {
  return c.agentId !== 0n && c.creditedRepayments >= minRepayments && c.writeOffs === 0;
}
```

On BSC, after deployment, pass `bscClient(rpcUrl)`, the FloatPool address and the wallet to
`readCredit`.

`docs/examples/check.ts` type-checks this file and runs it against a local anvil chain with the
real FloatPool and JobVault (mock registry and mock USDT). It reads a wallet with no Agent ID, a
new holder, the same holder after one accepted job, and after one write-off. It checks the
rate, limit, headroom, repayment counts, write-off count, lost principal and the customer-side
write-off count against the expected values.

```
cd contracts && forge build
cd ../docs/examples
npm install
npm run check        # starts anvil on port 8555; set ANVIL_PORT to change it
```

`bscClient` is type-checked but not called by the check, because nothing is deployed on BSC
yet.
