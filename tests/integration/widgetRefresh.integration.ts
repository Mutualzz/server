import { permissionFlags } from "@mutualzz/bitfield";
import { GatewayOpcodes } from "@mutualzz/types";
import assert from "node:assert/strict";
import { once } from "node:events";
import Redis from "ioredis";
import { createServer, type Server } from "node:http";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { type GatewayConnection, identify, isEvent } from "./gatewayClient.ts";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

interface SentPush {
  to: string;
  title?: string;
  _contentAvailable?: boolean;
  data: { pushType: string; widgets?: string };
}

const VOICE_CHANNEL_ID = "3000";
const DM_CHANNEL_ID = "3100";
const EMPTY_DM_CHANNEL_ID = "3101";
const MEMBER_PHONE = "ExponentPushToken[member-ios]";

let server: TestServer;
let redis: Redis;
let pushServer: Server;
let ownerToken: string;
let memberToken: string;
let widgetToken: string;
let ownerGateway: GatewayConnection;
let memberGateway: GatewayConnection;
const pushes: SentPush[] = [];

const startPushServer = async () => {
  pushServer = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const isZipped = request.headers["content-encoding"] === "gzip";
    const messages = [
      JSON.parse(String(isZipped ? gunzipSync(raw) : raw)),
    ].flat() as SentPush[];
    pushes.push(...messages);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        data: messages.map((_message, index) => ({
          status: "ok",
          id: String(index),
        })),
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(pushServer, "listening");
  const address = pushServer.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return `http://127.0.0.1:${address.port}`;
};

const waitForPush = async (matches: (push: SentPush) => boolean) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const found = pushes.find(matches);
    if (found) return found;
    await delay(50);
  }
  throw new Error(`No matching push in ${JSON.stringify(pushes)}`);
};

const refreshFor = (scope: string) => (push: SentPush) =>
  push.data.widgets === scope;

const readWidget = (path: string) =>
  server.request("GET", `/widgets/${path}`, {
    headers: { "x-widget-token": widgetToken },
  });

const sendMessage = async (channelId: string, content: string) => {
  const sent = await server.request("POST", `/channels/${channelId}/messages`, {
    token: ownerToken,
    body: { content, nonce: String(Date.now()) },
  });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  return sent.body.id as string;
};

const setVoiceChannel = async (channelId: string | null) => {
  ownerGateway.unread.length = 0;
  ownerGateway.send(GatewayOpcodes.VoiceStateUpdate, {
    spaceId: SPACE_ID,
    channelId,
    client: "desktop",
  });
  await ownerGateway.waitFor(isEvent("VOICE_STATE_UPDATE"));
};

before(async () => {
  server = await startTestServer({
    voice: true,
    pushUrl: await startPushServer(),
  });
  await seed(server);
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });
  const { Connect, Speak, ViewChannel } = permissionFlags;
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 1, $2, 2, 'voice')`,
    [VOICE_CHANNEL_ID, SPACE_ID],
  );
  await server.pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", allow, deny)
     values ($1, $2, $2, $3, 0)`,
    [VOICE_CHANNEL_ID, SPACE_ID, ViewChannel | Connect | Speak],
  );
  await server.pool.query(
    `insert into channels (id, type) values ($1, 3), ($2, 3)`,
    [DM_CHANNEL_ID, EMPTY_DM_CHANNEL_ID],
  );
  await server.pool.query(
    `insert into channel_recipients ("channelId", "userId")
     values ($1, $3), ($1, $4), ($2, $4), ($2, $5)`,
    [
      DM_CHANNEL_ID,
      EMPTY_DM_CHANNEL_ID,
      USER_IDS.owner,
      USER_IDS.member,
      USER_IDS.admin,
    ],
  );
  await server.pool.query(
    `insert into push_tokens ("userId", token, platform)
     values ($1, $2, 'ios'), ($1, 'ExponentPushToken[member-android]', 'android')`,
    [USER_IDS.member, MEMBER_PHONE],
  );
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;
  widgetToken = (
    await server.request("POST", "/widgets/token", { token: memberToken })
  ).body.token;
  ownerGateway = (await identify(server.gatewayUrl, ownerToken)).connection;
  memberGateway = (await identify(server.gatewayUrl, memberToken)).connection;
});

after(async () => {
  await ownerGateway?.close();
  await memberGateway?.close();
  redis?.disconnect();
  await server?.stop();
  pushServer?.close();
});

describe("widget refresh", () => {
  test("nothing is sent to someone without widgets", async () => {
    await sendMessage(DM_CHANNEL_ID, "No widget yet");
    await setVoiceChannel(VOICE_CHANNEL_ID);
    await setVoiceChannel(null);
    await delay(1000);
    assert.deepEqual(pushes, []);
  });

  test("People shows the latest message of each chat", async () => {
    const messageId = await sendMessage(DM_CHANNEL_ID, "Hi **there**");
    const { status, body } = await readWidget("chats");
    assert.equal(status, 200);
    const [chat, emptyChat] = body.items;
    assert.equal(chat.id, DM_CHANNEL_ID);
    assert.equal(chat.name, "owner");
    assert.equal(chat.unread, true);
    assert.equal(chat.lastMessageId, messageId);
    assert.equal(chat.lastMessage, "Hi there");
    assert.equal(emptyChat.name, "admin");
    assert.equal(emptyChat.unread, false);
    assert.equal(emptyChat.lastMessage, null);

    const picked = await readWidget(`chats?ids=${EMPTY_DM_CHANNEL_ID}`);
    assert.deepEqual(
      picked.body.items.map((item: { id: string }) => item.id),
      [EMPTY_DM_CHANNEL_ID],
    );
    const foreign = await readWidget(`chats?ids=${OPEN_CHANNEL_ID}`);
    assert.deepEqual(foreign.body.items, []);
    assert.equal((await readWidget("chats?ids=abc")).status, 400);
  });

  test("a message refreshes the widgets of someone who is online", async () => {
    pushes.length = 0;
    await sendMessage(DM_CHANNEL_ID, "Are you there?");
    const push = await waitForPush(refreshFor("messages"));
    assert.equal(push.to, MEMBER_PHONE);
    assert.equal(push._contentAvailable, true);
    assert.equal(push.title, undefined);
    assert.equal(push.data.pushType, "widget");
  });

  test("a second message right after waits for its turn", async () => {
    pushes.length = 0;
    await sendMessage(DM_CHANNEL_ID, "And again");
    await delay(1000);
    assert.deepEqual(pushes, []);
  });

  test("reading a message doesn't delay the next one", async () => {
    await redis.del(
      `widgets:refreshed:messages:${USER_IDS.member}`,
      `widgets:refreshed:messages:${USER_IDS.member}:later`,
    );
    pushes.length = 0;
    const [chat] = (await readWidget("chats")).body.items;
    const read = await server.request("POST", "/widgets/ack", {
      headers: { "x-widget-token": widgetToken },
      body: { channelId: chat.id, messageId: chat.lastMessageId },
    });
    assert.equal(read.status, 204);
    await delay(500);
    assert.deepEqual(pushes, []);
    await sendMessage(DM_CHANNEL_ID, "One more");
    await waitForPush(refreshFor("messages"));
  });

  test("someone who is offline gets a notification and a refresh", async () => {
    await server.pool.query(
      `insert into push_tokens ("userId", token, platform)
       values ($1, 'ExponentPushToken[admin-ios]', 'ios')`,
      [USER_IDS.admin],
    );
    await redis.set(`widgets:messages:${USER_IDS.admin}`, "1");
    pushes.length = 0;
    const sent = await server.request(
      "POST",
      `/channels/${EMPTY_DM_CHANNEL_ID}/messages`,
      { token: memberToken, body: { content: "Hello", nonce: "1" } },
    );
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    const alert = await waitForPush((push) => push.data.pushType === "dm");
    assert.equal(alert.to, "ExponentPushToken[admin-ios]");
    const refresh = await waitForPush(refreshFor("messages"));
    assert.equal(refresh.to, "ExponentPushToken[admin-ios]");
  });

  test("a muted chat sends no notification", async () => {
    await server.pool.query(
      `insert into read_states ("userId", "channelId", "mutedUntil")
       values ($1, $2, now() + interval '1 day')
       on conflict ("userId", "channelId", type)
       do update set "mutedUntil" = excluded."mutedUntil"`,
      [USER_IDS.admin, EMPTY_DM_CHANNEL_ID],
    );
    pushes.length = 0;
    await server.request("POST", `/channels/${EMPTY_DM_CHANNEL_ID}/messages`, {
      token: memberToken,
      body: { content: "Muted", nonce: "2" },
    });
    await delay(1000);
    assert.deepEqual(pushes, []);
  });

  test("joining voice refreshes the Space widget", async () => {
    assert.equal((await readWidget(`spaces/${SPACE_ID}`)).status, 200);
    pushes.length = 0;
    await setVoiceChannel(VOICE_CHANNEL_ID);
    const push = await waitForPush(refreshFor("space"));
    assert.equal(push.to, MEMBER_PHONE);
    assert.equal(
      (await readWidget(`spaces/${SPACE_ID}`)).body.voiceMemberCount,
      1,
    );
    assert.equal(pushes.length, 1);
  });
});
