# Batch LLM Eval Harness — Docker Scale Demo

A fully-working demo of **embarrassingly parallel** container scaling.
Each Docker container independently pulls eval jobs from a Redis queue, calls Claude Haiku (or a mock), and writes results back — no inter-container communication, no coordination.

The demo shows **linear throughput scaling**: 10 workers finish a 100-job batch ~10× faster than 1 worker.

## Architecture

```
                       ┌──────────────────── frontend ─────────────────────┐
                       │                                                    │
  Browser ────────────▶│  nginx:80  ──────────────────────────────────────▶│  dashboard:3000
                       │                                                    │  (live progress UI)
                       └──────────────────────┬────────────────────────────┘
                                              │
                       ┌──────────────────── backend ──────────────────────┐
                       │                      │                             │
                       │           ┌──────────▼──────────┐                 │
                       │           │    redis:6379        │                 │
                       │           │  jobs:pending (LIST) │                 │
                       │           │  results      (LIST) │                 │
                       │           │  stats:*      (HASH) │                 │
                       │           └──────────┬──────────┘                 │
                       │       BLMOVE (atomic pop)                          │
                       │   ┌───────┴────────────────────────────────┐      │
                       │   │  worker  worker  worker  …  worker      │      │
                       │   │  (each container works completely       │      │
                       │   │   independently — no coordination)      │      │
                       │   └────────────────────────────────────────┘      │
                       └───────────────────────────────────────────────────┘
```

### How the queue works

Workers use `BLMOVE jobs:pending → jobs:processing:{hostname}` — a Redis atomic operation that:
1. Pops one job from the shared queue in a single command (no race conditions)
2. Holds it in a per-worker processing list until confirmed done
3. If a worker crashes, the job survives in its processing list and is re-queued on restart

## Services

| Service | Role |
|---------|------|
| `redis` | Shared queue and state store |
| `seeder` | One-shot job pusher (runs via `make seed`) |
| `worker` | **The service you scale** — pulls and evaluates jobs |
| `dashboard` | Node.js HTTP server reading Redis stats |
| `nginx` | Reverse proxy → dashboard |

## Quick Start (mock mode — no API key needed)

```bash
# 1. Start the stack with 3 workers
make up

# 2. Push 100 eval jobs onto the queue
make seed

# 3. Open the dashboard
open http://localhost

# 4. While the batch runs, hot-add more workers
make scale SCALE=10

# 5. Reset and repeat with a bigger batch
make reset JOBS=500

# 6. Tear down
make down
```

## Live Mode (real Claude API calls)

```bash
make up MOCK_MODE=false ANTHROPIC_API_KEY=sk-ant-…
make seed JOBS=60
```

Workers call **claude-haiku-4-5** (fastest, cheapest model — ~$0.001 for a 100-job batch).

## Makefile Targets

```
make up    [SCALE=N] [MOCK_MODE=true|false]   Start stack, build images
make seed  [JOBS=N]                            Push N jobs (clears previous run)
make scale [SCALE=N]                           Hot-scale workers (no restart)
make watch                                     Poll stats in terminal (needs jq)
make reset [JOBS=N]                            Flush Redis + re-seed
make logs                                      Follow worker logs
make down                                      Stop everything
make clean                                     Remove containers + images
```

## What to Watch For

Run the same batch (`make reset JOBS=100`) at different scales and compare the elapsed time shown on the dashboard:

| Workers | Approx time (mock) |
|---------|-------------------|
| 1       | ~100s              |
| 3       | ~35s               |
| 10      | ~11s               |
| 20      | ~6s                |

(Mock latency is 400–2000ms per job; actual times vary.)

## File Reference

```
scale-app/
├── Makefile                   make up / seed / scale / watch / reset / down
├── docker-compose.yml         Service definitions (worker, seeder, dashboard, redis, nginx)
├── nginx.conf                 Reverse proxy → dashboard
│
├── seeder/
│   ├── Dockerfile
│   ├── package.json
│   ├── seeder.js              Clears Redis, pushes JOB_COUNT jobs, exits
│   └── evals.json             60 eval templates (math, geography, science, history, logic)
│
├── worker/
│   ├── Dockerfile
│   ├── package.json
│   └── worker.js              BLMOVE loop → Claude Haiku (or mock) → write result
│
├── dashboard/
│   ├── Dockerfile
│   ├── package.json
│   ├── server.js              GET /api/stats reads Redis, GET / serves HTML
│   └── public/
│       └── index.html         Live dashboard — auto-refreshes every second
│
└── app/                       (original hit-counter demo — not used in this version)
```

## Key Concepts

1. **Embarrassingly parallel**: workers share nothing but the Redis queue. Docker Compose's DNS load-balancer isn't involved — each worker atomically claims exactly one job.

2. **Crash-safe reliable queue**: `BLMOVE` (not `BRPOP`) moves the job into a per-worker list before processing. A crashed worker doesn't lose its in-flight job.

3. **Zero-downtime scaling**: `docker compose up -d --scale worker=N --no-recreate` adds workers without restarting existing ones. The new containers immediately start pulling from the queue.

4. **Mock mode**: simulates 400–2000ms API latency with ~80% pass rate. Shows the throughput curve without spending API credits.
