const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const Redis = require("ioredis");

module.exports = async function viewerFixture(t) {
  const path = `/tmp/viewer-${randomUUID()}.sock`;
  const child = spawn("redis-server", ["--port", "0", "--unixsocket", path, "--save", "", "--appendonly", "no"]);
  t.after(() => child.kill());
  for (let i = 0; i < 100 && !require("node:fs").existsSync(path); i++) {
    if (child.exitCode !== null) throw new Error(child.stdout.read()?.toString() || "Redis exited");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const redis = new Redis({ path, lazyConnect: true, maxRetriesPerRequest: null });
  t.after(() => redis.disconnect());
  await redis.connect();

  const duplicate = redis.duplicate.bind(redis);
  redis.duplicate = () => {
    const client = duplicate();
    t.after(() => client.disconnect());
    return client;
  };

  function stub(name, exports) {
    const filename = require.resolve("../src/" + name);
    require.cache[filename] = { filename, loaded: true, exports };
  }
  redis.createBullConnection = () => redis.duplicate();
  stub("config/redis", redis);
  return { redis, stub };
};
