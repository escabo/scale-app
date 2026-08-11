/**
 * seeder.js — one-shot job seeder
 *
 * Clears any previous run state, then pushes JOB_COUNT eval jobs
 * (cycled from evals.json) onto the Redis queue and exits.
 *
 * Redis keys written:
 *   jobs:pending   LIST  – JSON job objects, right-end is consumed first
 *   meta           HASH  – total, seeded_at, status
 */

'use strict';

const { createClient } = require('redis');
const { readFileSync }  = require('fs');
const { join }          = require('path');

const REDIS_URL  = process.env.REDIS_URL  || 'redis://localhost:6379';
const JOB_COUNT  = parseInt(process.env.JOB_COUNT || '100', 10);

const evals = JSON.parse(readFileSync(join(__dirname, 'evals.json'), 'utf8'));

async function main() {
  const redis = createClient({ url: REDIS_URL });
  redis.on('error', err => { console.error('Redis error:', err); });
  await redis.connect();

  console.log(`Connected to Redis at ${REDIS_URL}`);
  console.log(`Seeding ${JOB_COUNT} jobs from ${evals.length} eval templates…`);

  // ── 1. Clear previous run state ───────────────────────────────────────────
  const keys = await redis.keys('jobs:*');
  const allKeys = [...keys, 'results', 'meta'];
  const statKeys = await redis.keys('stats:*');
  const toDelete = [...allKeys, ...statKeys].filter(Boolean);

  if (toDelete.length > 0) {
    await redis.del(toDelete);
    console.log(`Cleared ${toDelete.length} key(s) from previous run.`);
  }

  // ── 2. Push jobs ──────────────────────────────────────────────────────────
  const pipeline = redis.multi();

  for (let i = 0; i < JOB_COUNT; i++) {
    const template = evals[i % evals.length];
    const job = {
      id:       i,
      category: template.category,
      prompt:   template.prompt,
      expected: template.expected,
    };
    // RPUSH so BLMOVE(LEFT→RIGHT) pops in order
    pipeline.rPush('jobs:pending', JSON.stringify(job));
  }

  pipeline.hSet('meta', {
    total:      JOB_COUNT,
    seeded_at:  Date.now(),
    status:     'running',
  });

  await pipeline.exec();

  console.log(`✓ Pushed ${JOB_COUNT} jobs. Queue ready.`);
  await redis.disconnect();
}

main().catch(err => {
  console.error('Seeder failed:', err);
  process.exit(1);
});
