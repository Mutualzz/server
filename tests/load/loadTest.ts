import { GatewayOpcodes } from "@mutualzz/types";
import Redis from "ioredis";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
} from "../integration/testServer.ts";

const LEVELS = (process.env.LOAD_LEVELS ?? "250,500,1000,2000")
  .split(",")
  .map(Number);
const MESSAGES_PER_SECOND = Number(process.env.LOAD_RATE ?? 5);
const GATEWAYS = Math.max(1, Number(process.env.LOAD_GATEWAYS ?? 1));
const PHASE_SECONDS = Number(process.env.LOAD_SECONDS ?? 20);
const CONNECT_BATCH = 25;
const SAMPLE_CLIENTS = 50;
const SENDERS = Math.max(4, Math.ceil(MESSAGES_PER_SECOND / 1.5));
const HEARTBEAT_MS = 30_000;
const FIRST_USER_ID = 100_000n;
const SECRET = "test";
const MAX_GOOD_P95_MS = 2_000;
const MIN_GOOD_DELIVERY = 0.99;
const CLOCK_TICKS_PER_SECOND = 100;

interface LoadClient {
  socket: WebSocket;
  readyMs: number;
  delivered: number;
  latencies: number[] | null;
}

const base64Url = (value: string | Buffer) =>
  Buffer.from(value).toString("base64url");

const sessionToken = (userId: string) => {
  const data = `${base64Url(userId)}.${base64Url(String(Date.now()))}`;
  const signature = base64Url(
    createHmac("sha256", SECRET).update(data).digest(),
  );
  return `${data}.${signature}`;
};

const percentile = (values: number[], fraction: number) => {
  if (values.length === 0) return Number.NaN;
  const sorted = values.toSorted((first, second) => first - second);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))
  ];
};

const cpuTicks = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(fields[11]) + Number(fields[12]);
};

const rssMegabytes = (pid: number) => {
  const line = readFileSync(`/proc/${pid}/status`, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("VmRSS:"));
  return Math.round(Number(line?.split(/\s+/)[1] ?? 0) / 1024);
};

const createUsers = async (server: TestServer, count: number) => {
  await server.pool.query(
    `insert into users (id, username, email, "accentColor", "defaultAvatar", "dateOfBirth", hash)
     select id, 'load' || id, 'load' || id || '@example.com', '#ffffff', '{"type":0}', '2000-01-01', 'unused'
     from generate_series($1::bigint, $1::bigint + $2 - 1) as id`,
    [FIRST_USER_ID.toString(), count],
  );
  await server.pool.query(
    `insert into space_members ("spaceId", "userId")
     select $1, id from generate_series($2::bigint, $2::bigint + $3 - 1) as id`,
    [SPACE_ID, FIRST_USER_ID.toString(), count],
  );
};

const createTokens = async (server: TestServer, count: number) => {
  const redis = new Redis({
    host: "127.0.0.1",
    port: Number(server.redisPort),
  });
  const tokens: string[] = [];
  const pipeline = redis.pipeline();
  for (let index = 0; index < count; index++) {
    const userId = (FIRST_USER_ID + BigInt(index)).toString();
    const token = sessionToken(userId);
    tokens.push(token);
    pipeline.set(
      `rest:sessions:${token}`,
      JSON.stringify({
        sessionId: randomUUID(),
        userId,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      }),
      "EX",
      86_400,
    );
  }
  await pipeline.exec();
  redis.disconnect();
  return tokens;
};

const connectClient = async (
  gatewayUrl: string,
  token: string,
  sampled: boolean,
): Promise<LoadClient> => {
  const socket = new WebSocket(gatewayUrl, {
    headers: { "user-agent": "mutualzz-load-test" },
  });
  const client: LoadClient = {
    socket,
    readyMs: 0,
    delivered: 0,
    latencies: sampled ? [] : null,
  };
  const startedAt = performance.now();

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("READY timed out")),
      120_000,
    );
    socket.on("message", (raw) => {
      const text = String(raw);
      if (!client.readyMs && text.includes('"READY"')) {
        client.readyMs = performance.now() - startedAt;
        clearTimeout(timer);
        resolve();
        return;
      }
      if (!text.includes('"MESSAGE_CREATE"') || !text.includes("load:")) return;
      client.delivered += 1;
      if (client.latencies) {
        const sentAt = Number(/load:(\d+)/.exec(text)?.[1]);
        client.latencies.push(Date.now() - sentAt);
      }
    });
    socket.once("close", () => reject(new Error("Socket closed before READY")));
  });

  await once(socket, "open");
  socket.send(JSON.stringify({ op: GatewayOpcodes.Identify, d: { token } }));
  await ready;
  return client;
};

const sendMessages = async (server: TestServer, senderTokens: string[]) => {
  const total = MESSAGES_PER_SECOND * PHASE_SECONDS;
  const gapMs = 1_000 / MESSAGES_PER_SECOND;
  let failed = 0;
  const requests: Promise<void>[] = [];
  for (let index = 0; index < total; index++) {
    const token = senderTokens[index % senderTokens.length];
    requests.push(
      fetch(`${server.restUrl}/channels/${OPEN_CHANNEL_ID}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ content: `load:${Date.now()}` }),
      }).then((response) => {
        if (response.status !== 201) failed += 1;
      }),
    );
    await delay(gapMs);
  }
  await Promise.all(requests);
  return { sent: total - failed, failed };
};

const main = async () => {
  const highest = Math.max(...LEVELS);
  console.log(
    `Load test: levels ${LEVELS.join(", ")}, ${MESSAGES_PER_SECOND} messages/s for ${PHASE_SECONDS}s, ${GATEWAYS} gateway process(es), everyone in one space`,
  );

  const server = await startTestServer({
    realtime: true,
    extraGateways: GATEWAYS - 1,
  });
  const clients: LoadClient[] = [];
  const heartbeat = setInterval(() => {
    for (const client of clients)
      if (client.socket.readyState === WebSocket.OPEN)
        client.socket.send(JSON.stringify({ op: GatewayOpcodes.Heartbeat }));
  }, HEARTBEAT_MS);

  try {
    await seed(server);
    await createUsers(server, highest + SENDERS);
    const tokens = await createTokens(server, highest + SENDERS);
    const senderTokens = tokens.slice(highest);
    const pids = [server.serverPid, ...server.extraGatewayPids].filter(
      (pid): pid is number => pid !== undefined,
    );
    if (pids.length !== GATEWAYS) throw new Error("Missing a process id");
    const ticksPerProcess = () => pids.map(cpuTicks);
    const coresPerProcess = (before: number[], seconds: number) =>
      ticksPerProcess().map(
        (ticks, index) =>
          (ticks - before[index]) / CLOCK_TICKS_PER_SECOND / seconds,
      );

    const results = [];
    for (const level of LEVELS) {
      const connectStart = performance.now();
      const connectTicks = ticksPerProcess();
      while (clients.length < level) {
        const batch = tokens
          .slice(
            clients.length,
            Math.min(level, clients.length + CONNECT_BATCH),
          )
          .map((token, offset) =>
            connectClient(
              server.gatewayUrls[(clients.length + offset) % GATEWAYS],
              token,
              clients.length + offset < SAMPLE_CLIENTS,
            ),
          );
        clients.push(...(await Promise.all(batch)));
      }
      const connectSeconds = (performance.now() - connectStart) / 1_000;
      const connectCores = coresPerProcess(connectTicks, connectSeconds);

      await delay(2_000);
      for (const client of clients) {
        client.delivered = 0;
        client.latencies = client.latencies ? [] : null;
      }

      const phaseTicks = ticksPerProcess();
      const phaseStart = performance.now();
      const { sent, failed } = await sendMessages(server, senderTokens);
      await delay(3_000);
      const phaseSeconds = (performance.now() - phaseStart) / 1_000;
      const phaseCores = coresPerProcess(phaseTicks, phaseSeconds);
      const sum = (values: number[]) =>
        values.reduce((total, value) => total + value, 0);

      const delivered = clients.reduce(
        (sum, client) => sum + client.delivered,
        0,
      );
      const expected = sent * clients.length;
      const latencies = clients.flatMap((client) => client.latencies ?? []);
      const readyTimes = clients
        .slice(-CONNECT_BATCH * 4)
        .map((client) => client.readyMs);

      const result = {
        online: level,
        readyP95Ms: Math.round(percentile(readyTimes, 0.95)),
        connectCpuCores: Number(sum(connectCores).toFixed(2)),
        sentMessages: sent,
        failedSends: failed,
        deliveredPercent: Number(
          ((delivered / Math.max(1, expected)) * 100).toFixed(2),
        ),
        latencyP50Ms: Math.round(percentile(latencies, 0.5)),
        latencyP95Ms: Math.round(percentile(latencies, 0.95)),
        latencyMaxMs: Math.round(Math.max(...latencies, 0)),
        messageCpuCores: Number(sum(phaseCores).toFixed(2)),
        busiestProcessCores: Number(Math.max(...phaseCores).toFixed(2)),
        serverMemoryMb: sum(pids.map(rssMegabytes)),
      };
      results.push(result);
      console.table([result]);

      if (
        result.latencyP95Ms > MAX_GOOD_P95_MS ||
        delivered / Math.max(1, expected) < MIN_GOOD_DELIVERY
      ) {
        console.log(`Stopping: ${level} online is past what feels good.`);
        break;
      }
    }

    console.log("\nSummary");
    console.table(results);
  } finally {
    clearInterval(heartbeat);
    for (const client of clients) client.socket.terminate();
    await server.stop();
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
