/**
 * server.js — live progress dashboard
 *
 * GET /          → public/index.html
 * GET /api/stats → JSON snapshot of queue state from Redis
 */

'use strict';

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { createClient } = require('redis');

const PORT      = process.env.PORT      || 3000;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

const INDEX_HTML = path.join(__dirname, 'public', 'index.html');

// ── Redis ─────────────────────────────────────────────────────────────────────
const redis = createClient({ url: REDIS_URL });
redis.on('error', err => console.error('Redis error:', err));

// ── Stats builder ─────────────────────────────────────────────────────────────
async function buildStats() {
  const [meta, completed, pending, statKeys] = await Promise.all([
    redis.hGetAll('meta'),
    redis.lLen('results'),
    redis.lLen('jobs:pending'),
    redis.keys('stats:*'),
  ]);

  const total     = parseInt(meta?.total    || '0', 10);
  const seededAt  = parseInt(meta?.seeded_at || '0', 10);
  const elapsed   = seededAt ? Math.round((Date.now() - seededAt) / 1000) : 0;
  const passRate  = completed > 0
    ? 0  // computed from per-worker stats below
    : 0;

  // Per-worker stats
  const workerData = statKeys.length > 0
    ? await Promise.all(statKeys.map(async key => {
        const h  = await redis.hGetAll(key);
        const jobsDone  = parseInt(h.jobs_done  || '0', 10);
        const passCount = parseInt(h.pass_count || '0', 10);
        const totalMs   = parseFloat(h.total_ms  || '0');
        return {
          id:       key.replace('stats:', ''),
          jobs_done: jobsDone,
          pass_count: passCount,
          avg_ms:   jobsDone > 0 ? Math.round(totalMs / jobsDone) : 0,
        };
      }))
    : [];

  const totalDone   = workerData.reduce((s, w) => s + w.jobs_done,  0);
  const totalPassed = workerData.reduce((s, w) => s + w.pass_count, 0);
  const computedPassRate = totalDone > 0
    ? parseFloat((totalPassed / totalDone * 100).toFixed(1))
    : null;

  // Throughput: freeze at the last value once the queue is fully drained
  const isDone = total > 0 && totalDone >= total && pending === 0;
  let throughput;
  if (isDone && meta?.final_throughput) {
    // Already stored the final snapshot — return it unchanged every poll
    throughput = parseFloat(meta.final_throughput);
  } else {
    throughput = elapsed > 0 ? parseFloat((totalDone / elapsed).toFixed(2)) : 0;
    if (isDone && throughput > 0) {
      // First time we detect completion — persist the snapshot
      await redis.hSet('meta', 'final_throughput', throughput);
    }
  }

  // ETA: seconds remaining
  const remaining = total - totalDone;
  const eta = (throughput > 0 && remaining > 0)
    ? Math.round(remaining / throughput)
    : null;

  // Recent results: last 15 (LPUSH → head is newest)
  const rawRecent = await redis.lRange('results', 0, 14);
  const recent = rawRecent.map(r => {
    try { return JSON.parse(r); } catch { return null; }
  }).filter(Boolean);

  return {
    total,
    completed: totalDone,
    pending,
    passRate:  computedPassRate,
    elapsed,
    throughput,
    eta,
    workers:   workerData.sort((a, b) => b.jobs_done - a.jobs_done),
    recent,
  };
}

// ── HTTP server ───────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  // CORS for local dev
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.url === '/api/stats' && req.method === 'GET') {
    try {
      const stats = await buildStats();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
    } catch (err) {
      console.error('Stats error:', err);
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if ((req.url === '/' || req.url === '/index.html') && req.method === 'GET') {
    try {
      const html = fs.readFileSync(INDEX_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ── Start ─────────────────────────────────────────────────────────────────────
(async () => {
  await redis.connect();
  console.log(`Dashboard: Redis connected at ${REDIS_URL}`);

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Dashboard listening on http://0.0.0.0:${PORT}`);
  });
})().catch(err => {
  console.error('Dashboard failed to start:', err);
  process.exit(1);
});
