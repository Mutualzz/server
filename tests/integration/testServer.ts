import { permissionFlags, roleFlags } from "@mutualzz/bitfield";
import { connect } from "amqplib";
import bcrypt from "bcrypt";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { execFileSync, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

const START_TIMEOUT_MS = 60_000;

export const PASSWORD = "correct horse battery staple";

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: "pipe" }).trim();

const startContainer = (image: string, port: number, ...options: string[]) => {
  const id = docker(
    "run",
    "--detach",
    "--rm",
    "--publish",
    `127.0.0.1::${port}`,
    ...options,
    image,
  );
  const address = docker("port", id, `${port}/tcp`).split("\n")[0];
  return { id, port: address.slice(address.lastIndexOf(":") + 1) };
};

const freePort = async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  if (address === null || typeof address === "string")
    throw new Error("No free port");
  return String(address.port);
};

const RTC_RANGE_SIZE = 100;
const RTC_SEARCH_START = 20_000;
const RTC_SEARCH_SPAN = 10_000;

const isPortFree = async (port: number) => {
  const tcp = createServer();
  const udp = createSocket("udp4");
  try {
    tcp.listen(port, "0.0.0.0");
    await once(tcp, "listening");
    udp.bind(port, "0.0.0.0");
    await once(udp, "listening");
    return true;
  } catch {
    return false;
  } finally {
    tcp.close();
    udp.close();
  }
};

const freeRtcRange = async () => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const start =
      RTC_SEARCH_START + Math.floor(Math.random() * RTC_SEARCH_SPAN);
    let allFree = true;
    for (let port = start; port <= start + RTC_RANGE_SIZE && allFree; port++)
      allFree = await isPortFree(port);
    if (allFree) return start;
  }
  throw new Error("No free port range for the voice server");
};

const waitFor = async (name: string, isReady: () => Promise<boolean>) => {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isReady().catch(() => false)) return;
    await delay(250);
  }
  throw new Error(`${name} did not start in time`);
};

interface TestServerOptions {
  realtime?: boolean;
  voice?: boolean;
  secondGateway?: boolean;
  extraGateways?: number;
  uploadLimitBytes?: number;
  monitorApiUrl?: string;
  pushUrl?: string;
  storageUrl?: string;
}

export const startTestServer = async ({
  realtime = false,
  voice = false,
  secondGateway = false,
  extraGateways = secondGateway ? 1 : 0,
  uploadLimitBytes,
  monitorApiUrl,
  pushUrl,
  storageUrl = "http://127.0.0.1:1",
}: TestServerOptions = {}) => {
  const startsRealtime = realtime || voice || extraGateways > 0;
  const containers: string[] = [];
  const launch = (...args: Parameters<typeof startContainer>) => {
    const container = startContainer(...args);
    containers.push(container.id);
    return container;
  };
  const removeContainers = () => {
    if (containers.length > 0)
      docker("rm", "--force", "--volumes", ...containers);
  };

  try {
    const postgres = launch(
      "postgres:17",
      5432,
      "--env",
      "POSTGRES_PASSWORD=test",
    );
    const redis = launch("redis:8", 6379);
    const rabbit = launch("rabbitmq:4.1.8-management", 5672);

    const database = `postgres://postgres:test@127.0.0.1:${postgres.port}/postgres`;
    const pool = new Pool({ connectionString: database });
    pool.on("error", () => undefined);

    await waitFor("Postgres", async () => {
      await pool.query("select 1");
      return true;
    });
    await waitFor("RabbitMQ", async () => {
      const connection = await connect(
        `amqp://guest:guest@127.0.0.1:${rabbit.port}`,
      );
      await connection.close();
      return true;
    });
    await migrate(drizzle(pool), {
      migrationsFolder: "./src/database/migrations",
    });

    const restPort = await freePort();
    const gatewayPort = await freePort();
    const bridgePort = await freePort();
    const voicePort = await freePort();
    const voiceRtcPort = voice ? String(await freeRtcRange()) : "";
    const voiceUrl = `ws://127.0.0.1:${voicePort}`;
    const sharedEnv = {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      ...(voice && { VOICE_ENDPOINT: voiceUrl }),
      DATABASE: database,
      REDIS_HOST: "127.0.0.1",
      REDIS_PORT: redis.port,
      RABBIT_HOSTNAME: "127.0.0.1",
      RABBIT_PORT: rabbit.port,
      RABBIT_USERNAME: "guest",
      RABBIT_PASSWORD: "guest",
      SECRET: "test",
      JWT_SECRET: "test",
      KLIPY_API_KEY: "test",
      POSTMARK_API_KEY: "test",
      BOT_TOKEN: "test",
      GAME_CATALOG_SYNC: "false",
      MIN_DESKTOP_VERSION: "6.30.0",
      MIN_DESKTOP_RUST_VERSION: "7.0.0-beta.2",
      MIN_MOBILE_VERSION: "typo",
      ...(uploadLimitBytes !== undefined && {
        UPLOAD_DAILY_LIMIT_BYTES: String(uploadLimitBytes),
      }),
      ...(monitorApiUrl !== undefined && {
        MONITOR_API_URL: monitorApiUrl,
        MONITOR_ADMIN_TOKEN: MONITOR_ADMIN_TOKEN,
      }),
      ...(pushUrl !== undefined && { EXPO_BASE_URL: pushUrl }),
      AWS_ENDPOINT: storageUrl,
      AWS_BUCKET: "test",
      AWS_ACCESS_KEY: "test",
      AWS_ACCESS_SECRET: "test",
    };
    const server = spawn(
      process.execPath,
      ["--import", "tsx", "./src/bundle/index.ts"],
      {
        env: {
          ...sharedEnv,
          SERVICES: startsRealtime ? "rest,realtime" : "rest",
          REST_PORT: restPort,
          WS_PORT: gatewayPort,
          MC_BRIDGE_PORT: bridgePort,
        },
      },
    );
    const extraGatewayPorts: string[] = [];
    for (let i = 0; i < extraGateways; i++)
      extraGatewayPorts.push(await freePort());
    const extraGatewayServers = extraGatewayPorts.map((port) =>
      spawn(process.execPath, ["--import", "tsx", "./src/bundle/index.ts"], {
        env: { ...sharedEnv, SERVICES: "gateway", WS_PORT: port },
      }),
    );

    let output = "";
    server.stdout.on("data", (chunk) => (output += chunk));
    server.stderr.on("data", (chunk) => (output += chunk));
    for (const extraGateway of extraGatewayServers) {
      extraGateway.stdout.on("data", (chunk) => (output += chunk));
      extraGateway.stderr.on("data", (chunk) => (output += chunk));
    }
    const extraGatewayExited = () =>
      extraGatewayServers.some(
        (extraGateway) => extraGateway.exitCode !== null,
      );

    const voiceServer = voice
      ? spawn(process.execPath, ["--import", "tsx", "./src/index.ts"], {
          cwd: "../voice",
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "production",
            VOICE_PORT: voicePort,
            ANNOUNCED_IP: "127.0.0.1",
            RTC_MIN_PORT: voiceRtcPort,
            RTC_MAX_PORT: String(Number(voiceRtcPort) + RTC_RANGE_SIZE),
            REDIS_HOST: "127.0.0.1",
            REDIS_PORT: redis.port,
            SECRET: "test",
          },
        })
      : null;
    voiceServer?.stdout.on("data", (chunk) => (output += chunk));
    voiceServer?.stderr.on("data", (chunk) => (output += chunk));
    const voiceExited = () =>
      voiceServer !== null && voiceServer.exitCode !== null;

    const url = `http://127.0.0.1:${restPort}`;
    const gatewayHealth = `http://127.0.0.1:${gatewayPort}/health`;
    const gatewayUrl = `ws://127.0.0.1:${gatewayPort}/?encoding=json&compress=none`;
    const stop = async () => {
      for (const extraGateway of extraGatewayServers)
        if (extraGateway.exitCode === null) {
          extraGateway.kill("SIGTERM");
          await once(extraGateway, "exit");
        }
      if (voiceServer && voiceServer.exitCode === null) {
        voiceServer.kill("SIGTERM");
        await once(voiceServer, "exit");
      }
      if (server.exitCode === null) {
        server.kill("SIGTERM");
        await once(server, "exit");
      }
      await pool.end();
      removeContainers();
    };

    try {
      await waitFor("Server", async () => {
        if (server.exitCode !== null || voiceExited()) return true;
        if (!(await fetch(`${url}/health`)).ok) return false;
        if (startsRealtime && !(await fetch(gatewayHealth)).ok) return false;
        if (extraGatewayExited()) return true;
        for (const port of extraGatewayPorts)
          if (!(await fetch(`http://127.0.0.1:${port}/health`)).ok)
            return false;
        return (
          !voice || (await fetch(`http://127.0.0.1:${voicePort}/health`)).ok
        );
      });
      if (server.exitCode !== null) throw new Error("Server exited");
      if (extraGatewayExited()) throw new Error("An extra gateway exited");
      if (voiceExited()) throw new Error("Voice server exited");
    } catch (error) {
      await stop();
      throw new Error(`${String(error)}\n${output.slice(-4000)}`, {
        cause: error,
      });
    }

    const request = async (
      method: string,
      path: string,
      options: {
        token?: string;
        body?: unknown;
        headers?: Record<string, string>;
      } = {},
    ) => {
      const response = await fetch(url + path, {
        method,
        headers: {
          ...options.headers,
          ...(options.token && { authorization: `Bearer ${options.token}` }),
          ...(options.body !== undefined && {
            "content-type": "application/json",
          }),
        },
        body:
          options.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
      };
    };

    const login = (username: string, password = PASSWORD) =>
      request("POST", "/auth/login", { body: { username, password } });

    return {
      pool,
      env: sharedEnv,
      request,
      login,
      stop,
      gatewayUrl,
      minecraftBridgeUrl: `ws://127.0.0.1:${bridgePort}/`,
      secondGatewayUrl: `ws://127.0.0.1:${extraGatewayPorts[0]}/?encoding=json&compress=none`,
      gatewayUrls: [gatewayPort, ...extraGatewayPorts].map(
        (port) => `ws://127.0.0.1:${port}/?encoding=json&compress=none`,
      ),
      extraGatewayPids: extraGatewayServers.map(
        (extraGateway) => extraGateway.pid,
      ),
      voiceUrl,
      restUrl: url,
      redisPort: redis.port,
      serverPid: server.pid,
      output: () => output,
    };
  } catch (error) {
    removeContainers();
    throw error;
  }
};

export type TestServer = Awaited<ReturnType<typeof startTestServer>>;

const { Administrator, ReadMessageHistory, SendMessages, ViewChannel } =
  permissionFlags;

export const SPACE_ID = "1000";
export const ADMIN_ROLE_ID = "1001";
export const OPEN_CHANNEL_ID = "2000";
export const HIDDEN_CHANNEL_ID = "2001";
export const MONITOR_ADMIN_TOKEN = "test-monitor-token";

export const USER_IDS = {
  owner: "1",
  admin: "2",
  member: "3",
  outsider: "4",
  leaver: "5",
};

export const seed = async ({ pool }: TestServer) => {
  const hash = await bcrypt.hash(PASSWORD, 4);

  for (const [username, id] of Object.entries(USER_IDS))
    await pool.query(
      `insert into users (id, username, email, "accentColor", "defaultAvatar", "dateOfBirth", hash)
       values ($1, $2, $3, '#ffffff', '{"type":0}', '2000-01-01', $4)`,
      [id, username, `${username}@example.com`, hash],
    );

  await pool.query(
    `insert into spaces (id, name, "ownerId") values ($1, 'Test space', $2)`,
    [SPACE_ID, USER_IDS.owner],
  );
  await pool.query(
    `insert into roles (id, "spaceId", name, allow, flags, position)
     values ($1, $1, '@everyone', $2, $3, 0), ($4, $1, 'Admin', $5, 0, 1)`,
    [
      SPACE_ID,
      ViewChannel | SendMessages | ReadMessageHistory,
      roleFlags.Everyone,
      ADMIN_ROLE_ID,
      Administrator,
    ],
  );
  await pool.query(
    `insert into space_members ("spaceId", "userId")
     values ($1, $2), ($1, $3), ($1, $4)`,
    [SPACE_ID, USER_IDS.owner, USER_IDS.admin, USER_IDS.member],
  );
  await pool.query(
    `insert into space_member_roles ("spaceId", "userId", "roleId")
     values ($1, $2, $3)`,
    [SPACE_ID, USER_IDS.admin, ADMIN_ROLE_ID],
  );
  await pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 0, $3, 0, 'open'), ($2, 0, $3, 1, 'hidden')`,
    [OPEN_CHANNEL_ID, HIDDEN_CHANNEL_ID, SPACE_ID],
  );
  await pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", deny)
     values ($1, $2, $2, $3)`,
    [HIDDEN_CHANNEL_ID, SPACE_ID, ViewChannel],
  );
};
