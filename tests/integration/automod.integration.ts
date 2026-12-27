import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import Redis from "ioredis";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

let server: TestServer;
let redis: Redis;
const tokens = {} as Record<"owner" | "admin" | "member" | "outsider", string>;

const ALERT_CHANNEL_ID = "2400";
const rulesPath = `/spaces/${SPACE_ID}/automod/rules`;

const call = (
  method: string,
  path: string,
  username: keyof typeof tokens,
  body?: object,
) => server.request(method, path, { token: tokens[username], body });

const send = (username: keyof typeof tokens, content: string) =>
  call("POST", `/channels/${OPEN_CHANNEL_ID}/messages`, username, { content });

const keywordRule = (overrides: Record<string, unknown> = {}) => ({
  name: "No cats",
  triggerType: 1,
  triggerMetadata: { keywordFilter: ["cat"] },
  actions: [{ type: 1, metadata: { customMessage: "No cats here" } }],
  enabled: true,
  ...overrides,
});

const createRule = async (body: object) => {
  const response = await call("POST", rulesPath, "owner", body);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: string };
};

const waitFor = async (check: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

const auditExists = (action: string) =>
  waitFor(async () => {
    const { rows } = await server.pool.query(
      `select 1 from space_audit_log where action = $1`,
      [action],
    );
    return rows.length > 0;
  });

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 0, $2, 5, 'mod-log')`,
    [ALERT_CHANNEL_ID, SPACE_ID],
  );
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });
  for (const username of ["owner", "admin", "member", "outsider"] as const)
    tokens[username] = (await server.login(username)).body.token;
});

const clearRateLimits = async () => {
  const keys = await redis.keys("rl:*");
  if (keys.length > 0) await redis.del(...keys);
};

afterEach(async () => {
  await clearRateLimits();
  const { body } = await call("GET", rulesPath, "owner");
  for (const rule of body as { id: string }[])
    await call("DELETE", `${rulesPath}/${rule.id}`, "owner");
  await call(
    "PATCH",
    `/spaces/${SPACE_ID}/members/${USER_IDS.member}/timeout`,
    "owner",
    { timeoutUntil: null },
  );
  await clearRateLimits();
});

after(async () => {
  redis?.disconnect();
  await server?.stop();
});

describe("automod", () => {
  test("only Manage Space can see and change rules", async () => {
    assert.equal((await call("GET", rulesPath, "member")).status, 403);
    assert.equal(
      (await call("POST", rulesPath, "member", keywordRule())).status,
      403,
    );
    assert.equal((await call("GET", rulesPath, "admin")).status, 200);
  });

  test("rule shape and limits are checked", async () => {
    assert.equal(
      (
        await call(
          "POST",
          rulesPath,
          "owner",
          keywordRule({ triggerMetadata: { regexPatterns: ["(abc"] } }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await call(
          "POST",
          rulesPath,
          "owner",
          keywordRule({
            actions: [{ type: 2, metadata: { channelId: "9999" } }],
          }),
        )
      ).status,
      400,
    );
    for (let i = 0; i < 6; i++)
      await createRule(keywordRule({ name: `Rule ${i}` }));
    assert.equal(
      (await call("POST", rulesPath, "owner", keywordRule())).status,
      400,
    );
  });

  test("a keyword rule blocks members, not admins, and alerts", async () => {
    await createRule(
      keywordRule({
        actions: [
          { type: 1, metadata: { customMessage: "No cats here" } },
          { type: 2, metadata: { channelId: ALERT_CHANNEL_ID } },
        ],
      }),
    );

    const blocked = await send("member", "I love my cat");
    assert.equal(blocked.status, 400);
    assert.equal(blocked.body.message, "No cats here");
    assert.equal(blocked.body.errors[0].path, "automod");

    assert.equal((await send("member", "catch me")).status, 201);
    assert.equal((await send("admin", "I love my cat")).status, 201);
    assert.equal((await send("owner", "I love my cat")).status, 201);

    assert.ok(
      await waitFor(async () => {
        const { rows } = await server.pool.query(
          `select content, embeds from messages where "channelId" = $1 and type = 7`,
          [ALERT_CHANNEL_ID],
        );
        return (
          rows.length === 1 &&
          rows[0].content === "I love my cat" &&
          rows[0].embeds[0].automod.matchedKeyword === "cat"
        );
      }),
    );
    assert.ok(await auditExists("automod.block_message"));
    assert.ok(await auditExists("automod.alert"));
  });

  test("disabled rules, allow lists and exempt channels let messages through", async () => {
    const rule = await createRule(keywordRule({ enabled: false }));
    assert.equal((await send("member", "a cat")).status, 201);

    await call("PATCH", `${rulesPath}/${rule.id}`, "owner", {
      enabled: true,
      triggerMetadata: { keywordFilter: ["*cat*"], allowList: ["location"] },
    });
    assert.equal((await send("member", "nice location")).status, 201);
    assert.equal((await send("member", "a cat")).status, 400);

    const exempted = await call("PATCH", `${rulesPath}/${rule.id}`, "owner", {
      exemptChannelIds: [OPEN_CHANNEL_ID],
    });
    assert.equal(exempted.status, 200, JSON.stringify(exempted.body));
    assert.equal((await send("member", "a cat")).status, 201);
  });

  test("edits are checked too", async () => {
    const sent = await send("member", "a dog");
    assert.equal(sent.status, 201);
    await createRule(keywordRule());
    const edited = await call(
      "PATCH",
      `/channels/${OPEN_CHANNEL_ID}/messages/${sent.body.id}`,
      "member",
      { content: "a cat" },
    );
    assert.equal(edited.status, 400);
  });

  test("the timeout action times the member out", async () => {
    await createRule(
      keywordRule({
        actions: [{ type: 3, metadata: { durationSeconds: 60 } }],
      }),
    );
    assert.equal((await send("member", "a cat")).status, 201);
    assert.ok(
      await waitFor(async () => {
        const { rows } = await server.pool.query(
          `select "timeoutUntil" from space_members where "spaceId" = $1 and "userId" = $2`,
          [SPACE_ID, USER_IDS.member],
        );
        return rows[0]?.timeoutUntil != null;
      }),
    );
    assert.ok(await auditExists("automod.timeout"));
  });

  test("mention spam blocks too many unique mentions", async () => {
    await createRule({
      name: "Mentions",
      triggerType: 5,
      triggerMetadata: { mentionTotalLimit: 2 },
      actions: [{ type: 1 }],
      enabled: true,
    });
    assert.equal(
      (await send("member", `<@${USER_IDS.owner}> <@${USER_IDS.admin}>`))
        .status,
      201,
    );
    assert.equal(
      (
        await send(
          "member",
          `<@${USER_IDS.owner}> <@${USER_IDS.admin}> <@${USER_IDS.outsider}>`,
        )
      ).status,
      400,
    );
  });

  test("the spam rule blocks repeated messages", async () => {
    await createRule({
      name: "Spam",
      triggerType: 3,
      triggerMetadata: {
        spam: {
          repeatedMessages: true,
          linkFloods: false,
          mentionRaids: false,
          fastFlooding: false,
        },
      },
      actions: [{ type: 1 }],
      enabled: true,
    });
    for (let i = 0; i < 3; i++)
      assert.equal((await send("member", "buy my stuff")).status, 201);
    assert.equal((await send("member", "Buy  my stuff")).status, 400);
  });

  test("the profile rule blocks a bad space bio", async () => {
    await createRule({
      name: "Names",
      triggerType: 6,
      triggerMetadata: { keywordFilter: ["badword"] },
      actions: [{ type: 1 }],
      enabled: true,
    });
    const blocked = await call(
      "PUT",
      `/@me/profile/spaces/${SPACE_ID}`,
      "member",
      { bio: "I say badword" },
    );
    assert.equal(blocked.status, 400);
    assert.equal(
      (
        await call("PUT", `/@me/profile/spaces/${SPACE_ID}`, "member", {
          bio: "hello",
        })
      ).status,
      200,
    );
    assert.equal((await send("member", "badword")).status, 201);
  });
});
