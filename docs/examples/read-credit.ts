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
