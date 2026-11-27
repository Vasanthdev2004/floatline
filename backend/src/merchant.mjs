// Data merchant: sells small datasets for USDT paid by a plain transfer.
//
// The server holds no private key. It only receives: it reads a payment's receipt over RPC,
// checks it, and releases the dataset.
//
// Honest limits:
// - A transaction hash is public, so anyone who knows it can fetch the dataset it paid for.
//   The check proves a payment happened; it is not access control. The datasets are built
//   from public chain data, so that is acceptable here.
// - Nothing on-chain forces an operator to spend an advance at this merchant.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseEventLogs, parseUnits, getAddress, isAddress, isHex } from 'viem';
import { ERC20_ABI } from './abi.mjs';
import { lower, money, receiptHash } from './chain.mjs';

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function loadCatalog(path) {
  if (!existsSync(path)) return [];
  const dir = dirname(path);
  const list = JSON.parse(readFileSync(path, 'utf8'));
  const seen = new Set();
  return list.map((d) => {
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(d.id)) throw new Error(`catalog: bad dataset id "${d.id}"`);
    if (seen.has(d.id)) throw new Error(`catalog: duplicate dataset id "${d.id}"`);
    seen.add(d.id);
    if (!/^\d+(\.\d{1,18})?$/.test(String(d.priceUSDT))) throw new Error(`catalog: bad price for "${d.id}"`);
    const file = resolve(dir, d.file);
    if (!existsSync(file)) throw new Error(`catalog: dataset file missing for "${d.id}": ${file}`);
    return { id: d.id, title: d.title, description: d.description, priceUSDT: String(d.priceUSDT), priceWei: parseUnits(String(d.priceUSDT), 18), file };
  });
}

export function createMerchant({ cfg, db, client }) {
  const catalog = loadCatalog(cfg.catalogPath);
  const byId = new Map(catalog.map((d) => [d.id, d]));

  const findRedemption = db.raw.prepare('SELECT * FROM redemptions WHERE tx_hash = ? AND log_index = ?');
  const insertRedemption = db.raw.prepare(
    'INSERT INTO redemptions (tx_hash, log_index, receipt_hash, dataset_id, payer, amount, redeemed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  function requireMerchant() {
    if (!cfg.merchantAddress) throw new HttpError(503, 'merchant_not_configured', 'The merchant address is not configured yet.');
    return cfg.merchantAddress;
  }

  return {
    datasets: catalog,

    catalog() {
      const payTo = requireMerchant();
      return {
        chainId: cfg.chainId,
        token: { symbol: 'USDT', address: cfg.usdt, decimals: 18 },
        payTo,
        minConfirmations: cfg.minConfirmations,
        howToBuy: 'Send the price in USDT to payTo with a plain transfer, wait for the confirmations, then GET /dataset/{id}?tx={txHash}&payer={yourAddress}.',
        datasets: catalog.map((d) => ({ id: d.id, title: d.title, description: d.description, priceUSDT: d.priceUSDT, payTo })),
      };
    },

    /// Check a payment and release the dataset it paid for.
    async redeem({ id, tx, payer }) {
      const merchant = requireMerchant();
      const dataset = byId.get(id);
      if (!dataset) throw new HttpError(404, 'unknown_dataset', `No dataset with id "${id}".`);
      if (typeof tx !== 'string' || !isHex(tx) || tx.length !== 66) {
        throw new HttpError(400, 'bad_tx', 'tx must be a transaction hash (0x + 64 hex characters).');
      }
      if (typeof payer !== 'string' || !isAddress(payer)) throw new HttpError(400, 'bad_payer', 'payer must be a 0x address.');
      const txHash = tx.toLowerCase();
      const payerAddr = getAddress(payer);

      let receipt;
      try {
        receipt = await client.getTransactionReceipt({ hash: txHash });
      } catch {
        throw new HttpError(409, 'tx_not_found', 'No receipt for that transaction yet. A tx hash means submitted, not confirmed: try again shortly.');
      }
      if (receipt.status !== 'success') throw new HttpError(402, 'tx_failed', 'That transaction failed on-chain, so it paid nothing.');

      const transfers = parseEventLogs({
        abi: ERC20_ABI,
        logs: receipt.logs.filter((l) => lower(l.address) === lower(cfg.usdt)),
        eventName: 'Transfer',
        strict: false,
      }).filter((e) => lower(e.args.from) === lower(payerAddr) && lower(e.args.to) === lower(merchant));
      if (transfers.length === 0) {
        throw new HttpError(402, 'no_payment', 'That transaction has no USDT transfer from this payer to the merchant.', { payTo: merchant });
      }

      const enough = transfers.filter((e) => e.args.value >= dataset.priceWei);
      if (enough.length === 0) {
        throw new HttpError(402, 'underpaid', `The payment is below the price of ${dataset.priceUSDT} USDT.`, {
          priceUSDT: dataset.priceUSDT,
          paidUSDT: money(transfers[0].args.value).exact,
        });
      }

      const head = await client.getBlockNumber({ cacheTime: 0 });
      const confirmations = Number(head - receipt.blockNumber) + 1;
      if (confirmations < cfg.minConfirmations) {
        throw new HttpError(409, 'not_enough_confirmations', `The payment has ${confirmations} of ${cfg.minConfirmations} confirmations. Try again in a few seconds.`, {
          confirmations,
          required: cfg.minConfirmations,
        });
      }

      // Each transfer releases one dataset, once. Asking again for the same dataset with the
      // same payment returns it again, so a dropped response costs the buyer nothing.
      let chosen = null;
      let repeat = false;
      for (const e of enough) {
        const prior = findRedemption.get(txHash, Number(e.logIndex));
        if (!prior) {
          chosen = e;
          break;
        }
        if (prior.dataset_id === id) {
          chosen = e;
          repeat = true;
          break;
        }
      }
      if (!chosen) throw new HttpError(409, 'already_redeemed', 'That payment was already used for a different dataset.');

      const logIndex = Number(chosen.logIndex);
      const rh = receiptHash(cfg, txHash, logIndex);
      if (!repeat) {
        try {
          insertRedemption.run(txHash, logIndex, rh, id, lower(payerAddr), chosen.args.value.toString(), Math.floor(Date.now() / 1000));
        } catch {
          // Lost a race with an identical request; fall through if it was for this dataset.
          const prior = findRedemption.get(txHash, logIndex);
          if (!prior || prior.dataset_id !== id) throw new HttpError(409, 'already_redeemed', 'That payment was already used for a different dataset.');
        }
      }

      return {
        ok: true,
        id,
        title: dataset.title,
        priceUSDT: dataset.priceUSDT,
        paidUSDT: money(chosen.args.value).exact,
        payer: payerAddr,
        tx: txHash,
        logIndex,
        confirmations,
        receiptHash: rh,
        repeat,
        recordWith: `recordExpense(jobId, ${dataset.priceWei.toString()}, ${rh})`,
        dataset: JSON.parse(readFileSync(dataset.file, 'utf8')),
      };
    },
  };
}
