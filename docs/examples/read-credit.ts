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
