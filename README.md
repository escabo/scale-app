# Docker Compose `--scale` Demo

A minimal three-service stack that demonstrates how `docker compose --scale` works in practice: an Nginx load balancer sits in front of a stateless Node.js app that can be replicated to any number of containers, all sharing a single Redis instance for state.

## Architecture

```
             ┌──────────────────── frontend network ───────────────────────┐
             │                                                              │
  Browser ──▶│  nginx:80  ──────────────────────────────────────────────▶  │
             │   (host port 80:80)                                         │
             └──────────────────────────────┬───────────────────────────────┘
                                            │
             ┌──────────────────── backend network ────────────────────────┐
             │                              │                               │
             │   ┌──────────────────────────▼────────────────────────┐     │
             │   │  app (replica 1)  app (replica 2)  app (replica N) │     │
             │   │  node:20-alpine — port 3000 (internal only)        │     │
             │   └───────────────────────────┬───────────────────────┘     │
             │                               │                              │
             │                       ┌───────▼───────┐                     │
             │                       │  redis:6379   │                     │
             │                       │ (internal only)│                    │
             │                       └───────────────┘                     │
             └─────────────────────────────────────────────────────────────┘
```

## Services

| Service | Image | Host Port | Role |
|---------|-------|-----------|------|
| `nginx` | `nginx:alpine` | `80` | Reverse proxy / load balancer |
| `app` | `node:20-alpine` | none | Stateless HTTP app — **the service you scale** |
| `redis` | `redis:7-alpine` | none | Shared counter (proves replicas share state) |

## Quick Start

### With Make (recommended)

```bash
make scale-up          # start with 5 replicas (default)
make scale-up SCALE=3  # override the replica count
make watch         # poll localhost every second to observe replica rotation
make down          # stop everything
```

Run `make help` at any time to see all available targets.

### Step by step

**1. Install dependencies** (runs `npm install` inside the container — no local Node.js required):
```bash
docker compose run --rm app npm install
```

**2. Start with a specific number of app replicas:**
```bash
docker compose up -d --scale app=5
```

**3. Watch load distribution in real time:**
```bash
make watch   # polls localhost every second — Ctrl-C to stop
```

You'll see different container hostnames alongside a monotonically increasing counter — proof that traffic is spreading across replicas and they all share the same state:

```
Hello from container: a3f1b2c4d5e6
Total hits across all replicas: 1

Hello from container: b7e8f9a0b1c2
Total hits across all replicas: 2

Hello from container: a3f1b2c4d5e6
Total hits across all replicas: 3
```

**4. Scale up or down while running:**
```bash
make scale-up            # back to 5 replicas
make scale-up SCALE=3    # or any custom count
make scale-down          # back to 1 replica
```

**5. Tear down:**
```bash
docker compose down
```

## How It Works

### Why `app` has no `ports` mapping

The `app` service deliberately omits a `ports:` entry in `compose.yml`. If it mapped a host port (e.g. `3000:3000`), scaling to more than one replica would immediately fail — only one process can bind a given host port at a time. By keeping the port *internal only*, all replicas can run concurrently and are only reachable from within the Docker network.

```yaml
# ✅ Correct — no host port, can scale freely
app:
  image: node:20-alpine
  # (no ports: entry)

# ❌ Wrong — would fail at replica 2
app:
  ports:
    - "3000:3000"
```

### How Nginx reaches all replicas

Nginx is configured with a subtle but critical trick to enable per-request DNS resolution:

```nginx
resolver 127.0.0.11 valid=5s;   # Docker's internal DNS
set $upstream app:3000;          # Variable forces re-resolution per request
proxy_pass http://$upstream;
```

Without the `set $upstream` variable, Nginx caches the single IP it resolved at startup and never discovers the new replicas. By storing the upstream in a variable, Nginx re-queries Docker's DNS resolver on every request — which returns the IPs of all live replicas in round-robin order.

`127.0.0.11` is the address of Docker's built-in DNS server, available inside every container. The `valid=5s` TTL means Nginx will pick up newly scaled-in replicas within 5 seconds.

### Shared state via Redis

The Node.js app increments a single `hits` key on every request:

```js
const hits = await redis.incr("hits");
res.end(
  `Hello from container: ${os.hostname()}\n` +
  `Total hits across all replicas: ${hits}\n`
);
```

`os.hostname()` returns the container's short ID — so even though the hit counter climbs globally, you can watch different container IDs serve the requests, confirming the load distribution is real.

### Network isolation

Two named networks partition traffic:

- **`frontend`** — only `nginx` and `app` are connected here. This is the path from the outside world to the load balancer and into the app tier.
- **`backend`** — `app` and `redis` are connected here. Redis is never reachable from `nginx` directly, and is never exposed to the host.

## File Reference

```
scale-app/
├── Makefile             # Convenience targets: install, up, scale, down, logs, demo
├── docker-compose.yml   # Service definitions, networks
├── nginx.conf           # Reverse proxy config with DNS re-resolution trick
└── app/
    ├── server.js        # Node.js HTTP server (Redis counter + hostname)
    └── package.json     # Single dependency: redis client
```

## Key Takeaways

1. **Never bind host ports on a service you intend to scale.** Let containers communicate over internal networks instead.
2. **Nginx's DNS caching will bite you.** Use `resolver 127.0.0.11` and a `set $upstream` variable to force per-request DNS lookups when load-balancing across dynamic replicas.
3. **Docker's embedded DNS handles discovery automatically.** You don't need a separate service registry — scaling a service registers all its replicas under the same DNS name instantly.
4. **State must live outside the app containers.** Replicas are ephemeral; put anything that needs to survive a scale-down (session data, counters, queues) in a dedicated service like Redis.
