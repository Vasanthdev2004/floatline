// Floatline backend: the data merchant and the read-only API, in one small server.
//
//   GET /health
//   GET /catalog                         datasets, prices and where to pay
//   GET /dataset/:id?tx=&payer=          check a payment and release the dataset
//   GET /api/stats                       headline numbers
//   GET /api/jobs?status=&party=&limit=&offset=
//   GET /api/jobs/featured               latest credited settlement, or the best available receipt
//   GET /api/jobs/:jobId                 one job, its timeline and settlement receipt
//   GET /api/credit/:address             credit for an address, with rate history
//   GET /api/pool                        pool numbers, caps, admin, eligible customers
//   GET /api/pool/history                every pool event that moves money, with running totals
//   GET /api/gate                        distinct Agent ID holders that have interacted
//   GET /api/quote?operator=&price=&customer=&budget=  what FloatPool would advance on a job
//
// Every route is a GET and nothing here writes to the chain or holds a key.

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { createClient, createLogsClient } from './chain.mjs';
import { openDb } from './db.mjs';
import { createIndexer } from './indexer.mjs';
import { createMerchant, HttpError } from './merchant.mjs';
import { createApi } from './api.mjs';

function rateLimiter(perMinute) {
  const hits = new Map();
  return async (c, next) => {
    const ip = c.req.header('x-forwarded-for')?.split(',')[0].trim() || c.env?.incoming?.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = hits.get(ip);
    if (!entry || now - entry.start > 60_000) hits.set(ip, { start: now, n: 1 });
    else if (++entry.n > perMinute) return c.json({ ok: false, error: 'rate_limited', message: 'Too many requests. Try again in a minute.' }, 429);
    if (hits.size > 10_000) hits.clear();
    await next();
  };
}

export function createApp(cfg, { log = () => {} } = {}) {
  const client = createClient(cfg);
  const db = openDb(cfg.dbPath);
  const merchant = createMerchant({ cfg, db, client });
  const indexer = cfg.contractsDeployed ? createIndexer({ cfg, db, client, logsClient: createLogsClient(cfg), log }) : null;
  const api = cfg.contractsDeployed ? createApi({ cfg, db, client, indexer }) : null;

  const app = new Hono();
  app.use('*', cors({ origin: cfg.corsOrigin, allowMethods: ['GET', 'OPTIONS'] }));
  app.use('*', rateLimiter(Number(process.env.RATE_LIMIT_PER_MINUTE ?? 240)));

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ ok: false, error: err.code, message: err.message, ...err.extra }, err.status);
    log(`error on ${c.req.path}: ${err?.shortMessage ?? err?.message ?? err}`);
    return c.json({ ok: false, error: 'internal', message: 'Something went wrong reading the chain. Try again.' }, 500);
  });
  app.notFound((c) => c.json({ ok: false, error: 'not_found', message: 'No such route.' }, 404));

  app.get('/health', (c) =>
    c.json({
      ok: true,
      chainId: cfg.chainId,
      contractsDeployed: cfg.contractsDeployed,
      merchantConfigured: Boolean(cfg.merchantAddress),
      datasets: merchant.datasets.length,
      index: indexer ? indexer.state() : null,
    }),
  );

  // ── merchant ──
  app.get('/catalog', (c) => c.json(merchant.catalog()));
  app.get('/dataset/:id', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await merchant.redeem({ id: c.req.param('id'), tx: c.req.query('tx'), payer: c.req.query('payer') }));
  });

  // ── read API ──
  const needsContracts = async (c, next) => {
    if (!api) throw new HttpError(503, 'not_deployed', 'The Floatline contracts are not deployed yet.');
    // Serve what is indexed; refresh in the background if the index is stale.
    const { lastSyncAt } = indexer.state();
    const stale = lastSyncAt === null || Date.now() / 1000 - lastSyncAt > cfg.syncIntervalMs / 1000;
    // First request: wait for the index. If it cannot be built, say why instead of showing
    // an empty site.
    if (lastSyncAt === null) {
      try {
        await indexer.sync();
      } catch {
        throw new HttpError(503, 'index_unavailable', indexer.state().indexError ?? 'The event index is not available yet.');
      }
    } else if (stale) indexer.sync().catch((e) => log(`sync failed: ${e?.shortMessage ?? e?.message}`));
    c.header('Cache-Control', 'public, max-age=15');
    await next();
  };
  app.use('/api/*', needsContracts);
  app.get('/api/stats', async (c) => c.json(await api.stats()));
  app.get('/api/jobs', async (c) =>
    c.json(await api.listJobs({ status: c.req.query('status'), party: c.req.query('party'), limit: c.req.query('limit'), offset: c.req.query('offset') })),
  );
  app.get('/api/jobs/featured', async (c) => c.json(await api.featuredSettlement()));
  app.get('/api/jobs/:jobId', async (c) => c.json(await api.jobDetail(c.req.param('jobId'))));
  app.get('/api/credit/:address', async (c) => c.json(await api.credit(c.req.param('address'))));
  app.get('/api/pool', async (c) => c.json(await api.poolInfo()));
  app.get('/api/pool/history', (c) => c.json(api.poolHistory()));
  app.get('/api/gate', async (c) => c.json(await api.gate()));
  app.get('/api/quote', async (c) =>
    c.json(await api.quote({ operator: c.req.query('operator'), customer: c.req.query('customer'), price: c.req.query('price'), budget: c.req.query('budget') })),
  );

  return { app, db, indexer, api, merchant, client };
}

export function start(cfg = loadConfig()) {
  const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
  const { app, indexer } = createApp(cfg, { log });
  let timer = null;
  if (indexer) {
    const tick = () => indexer.sync().catch((e) => log(`sync failed: ${e?.shortMessage ?? e?.message}`));
    tick();
    timer = setInterval(tick, cfg.syncIntervalMs);
  }
  const server = serve({ fetch: app.fetch, port: cfg.port });
  log(`floatline backend on :${cfg.port} (chain ${cfg.chainId}, contracts ${cfg.contractsDeployed ? 'configured' : 'NOT deployed'}, merchant ${cfg.merchantAddress ?? 'NOT configured'})`);
  return {
    server,
    stop() {
      if (timer) clearInterval(timer);
      server.close();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) start();
