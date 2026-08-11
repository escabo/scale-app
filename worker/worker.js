/**
 * worker.js — embarrassingly-parallel eval worker
 *
 * On startup:
 *   1. Re-queues any stale jobs left in jobs:processing:{hostname}
 *      from a previous crash (crash-safe reliable queue).
 *   2. Enters the main loop: BLMOVE jobs:pending → jobs:processing:{hostname}
 *   3. Processes each job (mock or real Claude API).
 *   4. Atomically records the result and removes the job from processing list.
 *
 * Redis keys used:
 *   jobs:pending              LIST – shared input queue
 *   jobs:processing:{id}      LIST – per-worker in-flight job (crash-safe)
 *   results                   LIST – all completed results (LPUSH → newest first)
 *   stats:{id}                HASH – jobs_done, pass_count, total_ms
 *   meta                      HASH – total, seeded_at, status
 */

'use strict';

const { createClient } = require('redis');
const os               = require('os');

const REDIS_URL     = process.env.REDIS_URL     || 'redis://localhost:6379';
const MOCK_MODE     = (process.env.MOCK_MODE    || 'true') !== 'false';
const API_KEY       = process.env.ANTHROPIC_API_KEY || '';
const MODEL         = 'claude-haiku-4-5-20251001';

const WORKER_ID     = os.hostname();
const PROCESSING_KEY = `jobs:processing:${WORKER_ID}`;
const STATS_KEY      = `stats:${WORKER_ID}`;

let running = true;
process.on('SIGTERM', () => { running = false; });
process.on('SIGINT',  () => { running = false; });

// ── Anthropic client (lazy — only used in live mode) ─────────────────────────
let anthropic = null;
function getClient() {
  if (!anthropic) {
    const Anthropic = require('@anthropic-ai/sdk');
    anthropic = new Anthropic({ apiKey: API_KEY });
  }
  return anthropic;
}

// ── Evaluate one job ──────────────────────────────────────────────────────────
async function evaluate(job) {
  const start = Date.now();

  if (MOCK_MODE) {
    // Simulate realistic API latency (400–2000 ms)
    await new Promise(r => setTimeout(r, 400 + Math.random() * 1600));
    // ~80 % pass rate in mock mode
    const score    = Math.random() < 0.80 ? 1 : 0;
    const response = score === 1
      ? `Mock: ${job.expected}`
      : `Mock: (wrong answer)`;
    return { score, response, duration: Date.now() - start };
  }

  // ── Real Claude call ────────────────────────────────────────────────────
  const client  = getClient();
  const message = await client.messages.create({
    model:      MODEL,
    max_tokens: 100,
    messages:   [{ role: 'user', content: job.prompt }],
  });

  const response = message.content[0].text.trim();
  const score    = response.toLowerCase().includes(job.expected.toLowerCase()) ? 1 : 0;
  return { score, response, duration: Date.now() - start };
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const redis = createClient({ url: REDIS_URL });
  redis.on('error', err => console.error(`[${WORKER_ID}] Redis error:`, err));
  await redis.connect();

  const mode = MOCK_MODE ? 'MOCK' : `LIVE → ${MODEL}`;
  console.log(`[${WORKER_ID}] Connected. Mode: ${mode}`);

  // ── Re-queue stale jobs from last crash ────────────────────────────────────
  let stale;
  while ((stale = await redis.lPop(PROCESSING_KEY)) !== null) {
    await redis.rPush('jobs:pending', stale);
    console.log(`[${WORKER_ID}] Re-queued stale job.`);
  }

  // ── Main polling loop ─────────────────────────────────────────────────────
  while (running) {
    let raw = null;
    try {
      // Atomically move one job: pending → processing
      // 2-second timeout so SIGTERM is picked up promptly
      raw = await redis.blMove('jobs:pending', PROCESSING_KEY, 'LEFT', 'RIGHT', 2);
    } catch (err) {
      if (!running) break;
      console.error(`[${WORKER_ID}] BLMOVE error:`, err.message);
      await new Promise(r => setTimeout(r, 1000));
      continue;
    }

    if (raw === null) continue; // timeout — loop to check `running`

    let job;
    try {
      job = JSON.parse(raw);
    } catch {
      console.error(`[${WORKER_ID}] Malformed job JSON, skipping.`);
      await redis.lRem(PROCESSING_KEY, 1, raw);
      continue;
    }

    console.log(`[${WORKER_ID}] Processing job ${job.id} (${job.category})`);

    let result;
    try {
      result = await evaluate(job);
    } catch (err) {
      console.error(`[${WORKER_ID}] Evaluate error on job ${job.id}:`, err.message);
      // Put the job back on the front of the queue so it isn't lost
      await redis.lPush('jobs:pending', raw);
      await redis.lRem(PROCESSING_KEY, 1, raw);
      await new Promise(r => setTimeout(r, 1000));
      continue;
    }

    const record = JSON.stringify({
      id:       job.id,
      category: job.category,
      prompt:   job.prompt,
      expected: job.expected,
      response: result.response,
      score:    result.score,
      duration: result.duration,
      worker:   WORKER_ID,
      ts:       Date.now(),
    });

    // Atomic: record result + update stats + remove from processing list
    await redis.multi()
      .lPush('results', record)
      .hIncrBy(STATS_KEY, 'jobs_done',   1)
      .hIncrBy(STATS_KEY, 'pass_count',  result.score)
      .hIncrByFloat(STATS_KEY, 'total_ms', result.duration)
      .lRem(PROCESSING_KEY, 1, raw)
      .exec();

    const icon = result.score === 1 ? '✓' : '✗';
    console.log(`[${WORKER_ID}] Job ${job.id} ${icon} in ${result.duration}ms`);
  }

  console.log(`[${WORKER_ID}] Shutting down.`);
  await redis.disconnect();
}

main().catch(err => {
  console.error('Worker crashed:', err);
  process.exit(1);
});
