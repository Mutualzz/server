import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import Redis from "ioredis";
import { startTestServer, type TestServer } from "./testServer.ts";

const SWEEP_INTERVAL_MS = 200;
const SWEEP_WINDOW_MS = 3_000;

let server: TestServer;
let redis: Redis;
const workers: ChildProcess[] = [];

const startProcess = async (services: string, role: string) => {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "./tests/integration/fixtures/serviceWorker.ts"],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        SERVICES: services,
        TEST_ROLE: role,
        REDIS_HOST: "127.0.0.1",
        REDIS_PORT: server.redisPort,
        SECRET: "test",
        JWT_SECRET: "test",
        DATABASE: "postgres://unused@127.0.0.1:1/unused",
        AWS_ENDPOINT: "http://127.0.0.1:1",
        AWS_BUCKET: "test",
        AWS_ACCESS_KEY: "test",
        AWS_ACCESS_SECRET: "test",
      },
    },
  );
  workers.push(child);
  let output = "";
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  const deadline = Date.now() + 30_000;
  while (!/ready|done/.test(output)) {
    if (child.exitCode !== null || Date.now() > deadline)
      throw new Error(`Worker failed:\n${output.slice(-2000)}`);
    await delay(100);
  }
  return child;
};

before(async () => {
  server = await startTestServer();
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });
});

after(async () => {
  for (const worker of workers) worker.kill("SIGKILL");
  redis?.disconnect();
  await server?.stop();
});

describe("calls between processes", () => {
  test("a call to a service with two copies runs once", async () => {
    await startProcess("gateway", "worker");
    await startProcess("gateway", "worker");
    await redis.del("test:sweeps");

    const caller = await startProcess("rest", "caller");
    if (caller.exitCode === null) await once(caller, "exit");

    assert.equal(Number(await redis.get("test:calls")), 5);
  });

  test("a background job runs in one copy at a time", async () => {
    await redis.del("test:sweeps");
    await delay(SWEEP_WINDOW_MS);
    const sweeps = Number(await redis.get("test:sweeps"));
    const ticks = SWEEP_WINDOW_MS / SWEEP_INTERVAL_MS;
    assert.ok(
      sweeps <= ticks + 2,
      `ran ${sweeps} times in ${ticks} ticks with two copies`,
    );
    assert.ok(sweeps >= ticks / 2, `only ran ${sweeps} times`);
  });
});
