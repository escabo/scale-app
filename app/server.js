const http = require("http");
const os   = require("os");
const { createClient } = require("redis");

const PORT = 3000;

const redis = createClient({ url: process.env.REDIS_URL });
redis.connect().catch(console.error);

const server = http.createServer(async (req, res) => {
  // Increment a shared counter so you can see all replicas share state
  const hits = await redis.incr("hits").catch(() => "redis unavailable");

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(
    `Hello from container: ${os.hostname()}\n` +
    `Total hits across all replicas: ${hits}\n`
  );
});

server.listen(PORT, () =>
  console.log(`App listening on port ${PORT} — container: ${os.hostname()}`)
);
