import { permissionFlags } from "@mutualzz/bitfield";
import { RelationshipType } from "@mutualzz/types";
import Redis from "ioredis";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  HIDDEN_CHANNEL_ID,
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

let server: TestServer;
let sessionToken: string;
let widgetToken: string;
let redis: Redis;

const HIDDEN_VOICE_CHANNEL_ID = "2401";
const LOUNGE_CHANNEL_ID = "2450";
const DM_CHANNEL_ID = "2402";
const FOREIGN_DM_CHANNEL_ID = "2403";

const upNext = (token?: string) =>
  server.request("GET", "/widgets/up-next", {
    headers: token ? { "x-widget-token": token } : {},
  });

const titles = async () =>
  (await upNext(widgetToken)).body.items.map(
    (item: { title: string }) => item.title,
  );

const addEvent = async (
  id: string,
  name: string,
  startsIn: string,
  options: { channelId?: string; status?: number; interested?: boolean } = {},
) => {
  await server.pool.query(
    `insert into space_events (id, "spaceId", name, "startsAt", "entityType", "channelId", status)
     values ($1, $2, $3, now() + $4::interval, $5, $6, $7)`,
    [
      id,
      SPACE_ID,
      name,
      startsIn,
      options.channelId ? 2 : 3,
      options.channelId ?? null,
      options.status ?? 1,
    ],
  );
  if (options.interested !== false)
    await server.pool.query(
      `insert into space_event_interests ("eventId", "userId") values ($1, $2)`,
      [id, USER_IDS.member],
    );
};

const inbox = async () =>
  (
    await server.request("GET", "/widgets/inbox", {
      headers: { "x-widget-token": widgetToken },
    })
  ).body;

const inboxMessageIds = async () =>
  (await inbox()).items.map((item: { messageId: string }) => item.messageId);

const ack = (channelId: string, messageId: string, token = widgetToken) =>
  server.request("POST", "/widgets/ack", {
    headers: { "x-widget-token": token },
    body: { channelId, messageId },
  });

const addDirectMessage = async (
  channelId: string,
  messageId: string,
  authorId: string,
  content: string,
) => {
  await server.pool.query(
    `insert into channels (id, type) values ($1, 3) on conflict do nothing`,
    [channelId],
  );
  await server.pool.query(
    `insert into channel_recipients ("channelId", "userId")
     values ($1, $2), ($1, $3) on conflict do nothing`,
    [channelId, USER_IDS.owner, USER_IDS.member],
  );
  await server.pool.query(
    `insert into messages (id, "channelId", "authorId", content)
     values ($1, $2, $3, $4)`,
    [messageId, channelId, authorId, content],
  );
  await server.pool.query(
    `update channels set "lastMessageId" = $2 where id = $1`,
    [channelId, messageId],
  );
};

const addMention = async (
  channelId: string,
  messageId: string,
  content: string,
) => {
  await server.pool.query(
    `insert into messages (id, "channelId", "spaceId", "authorId", content)
     values ($1, $2, $3, $4, $5)`,
    [messageId, channelId, SPACE_ID, USER_IDS.owner, content],
  );
  await server.pool.query(
    `insert into read_states ("userId", "channelId", "mentionCount", "lastMentionMessageId")
     values ($1, $2, 1, $3)
     on conflict ("userId", "channelId", type) do update
     set "mentionCount" = read_states."mentionCount" + 1,
         "lastMentionMessageId" = $3`,
    [USER_IDS.member, channelId, messageId],
  );
};

const addReminder = async (
  messageId: string,
  channelId: string,
  content: string,
  remindIn: string,
) => {
  await server.pool.query(
    `insert into messages (id, "channelId", "authorId", content)
     values ($1, $2, $3, $4)`,
    [messageId, channelId, USER_IDS.owner, content],
  );
  await server.pool.query(
    `insert into message_reminders ("userId", "messageId", "channelId", "remindAt")
     values ($1, $2, $3, now() + $4::interval)`,
    [USER_IDS.member, messageId, channelId, remindIn],
  );
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 1, $2, 5, 'hidden-voice'), ($3, 1, $2, 6, 'lounge')`,
    [HIDDEN_VOICE_CHANNEL_ID, SPACE_ID, LOUNGE_CHANNEL_ID],
  );
  await server.pool.query(
    `update channels set "iconEmojiName" = '🎧' where id = $1`,
    [LOUNGE_CHANNEL_ID],
  );
  await server.pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", deny)
     values ($1, $2, $2, $3)`,
    [HIDDEN_VOICE_CHANNEL_ID, SPACE_ID, permissionFlags.ViewChannel],
  );
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });
  sessionToken = (await server.login("member")).body.token;
});

after(async () => {
  redis?.disconnect();
  await server?.stop();
});

describe("widgets", () => {
  test("a widget token needs a session", async () => {
    assert.equal((await server.request("POST", "/widgets/token")).status, 401);
    const created = await server.request("POST", "/widgets/token", {
      token: sessionToken,
    });
    assert.equal(created.status, 200);
    widgetToken = created.body.token;
    assert.ok(widgetToken);
  });

  test("only a valid widget token can read Up Next", async () => {
    assert.equal((await upNext()).status, 401);
    assert.equal((await upNext("wrong")).status, 401);
    assert.equal((await upNext(sessionToken)).status, 401);
    assert.equal((await upNext(widgetToken)).status, 200);
  });

  test("the widget token doesn't work anywhere else", async () => {
    assert.equal(
      (await server.request("GET", "/@me", { token: widgetToken })).status,
      401,
    );
  });

  test("lists visible events the user is interested in and readable reminders", async () => {
    await addEvent("7001", "Later", "3 days");
    await addEvent("7002", "Soon", "1 hour");
    await addEvent("7003", "Not interested", "2 hours", { interested: false });
    await addEvent("7004", "Hidden", "2 hours", {
      channelId: HIDDEN_VOICE_CHANNEL_ID,
    });
    await addEvent("7005", "Canceled", "2 hours", { status: 4 });
    await server.pool.query(
      `insert into channels (id, type) values ($1, 3), ($2, 3)`,
      [DM_CHANNEL_ID, FOREIGN_DM_CHANNEL_ID],
    );
    await server.pool.query(
      `insert into channel_recipients ("channelId", "userId")
       values ($1, $2), ($1, $3), ($4, $2)`,
      [DM_CHANNEL_ID, USER_IDS.owner, USER_IDS.member, FOREIGN_DM_CHANNEL_ID],
    );
    await addReminder("8001", DM_CHANNEL_ID, "Read **this**", "1 day");
    await addReminder("8002", FOREIGN_DM_CHANNEL_ID, "Secret", "1 day");

    assert.deepEqual(await titles(), ["Soon", "Read this", "Later"]);
  });

  test("the inbox lists unread DMs and readable mentions, newest first", async () => {
    await addDirectMessage("2411", "9001", USER_IDS.owner, "Hi **there**");
    await addDirectMessage("2412", "9002", USER_IDS.owner, "Question");
    await addDirectMessage("2412", "9003", USER_IDS.member, "My answer");
    await addDirectMessage("2413", "9004", USER_IDS.owner, "Muted");
    await server.pool.query(
      `insert into read_states ("userId", "channelId", "mutedUntil")
       values ($1, 2413, now() + interval '1 day')`,
      [USER_IDS.member],
    );
    await addMention(OPEN_CHANNEL_ID, "9005", "Look at this");
    await addMention(HIDDEN_CHANNEL_ID, "9006", "Secret");

    const { unreadCount, items } = await inbox();
    assert.equal(unreadCount, 2);
    assert.deepEqual(
      items.map(
        ({ avatarUrl: _avatarUrl, ...item }: Record<string, unknown>) => item,
      ),
      [
        {
          kind: "mention",
          channelId: OPEN_CHANNEL_ID,
          messageId: "9005",
          authorName: "owner",
          place: "Test space #open",
          body: "Look at this",
        },
        {
          kind: "dm",
          channelId: "2411",
          messageId: "9001",
          authorName: "owner",
          place: null,
          body: "Hi there",
        },
      ],
    );
  });

  test("marking an older message as read keeps newer ones unread", async () => {
    await addDirectMessage("2411", "9010", USER_IDS.owner, "Newer");
    await addMention(OPEN_CHANNEL_ID, "9011", "Newer mention");

    assert.equal((await ack("2411", "9001")).status, 204);
    assert.equal((await ack(OPEN_CHANNEL_ID, "9005")).status, 204);
    assert.deepEqual(await inboxMessageIds(), ["9011", "9010"]);

    assert.equal((await ack("2411", "9010")).status, 204);
    assert.equal((await ack(OPEN_CHANNEL_ID, "9011")).status, 204);
    assert.equal((await inbox()).unreadCount, 0);

    assert.equal((await ack("2411", "9001")).status, 204);
    assert.equal((await inbox()).unreadCount, 0);
  });

  const spaceSummary = (spaceId = SPACE_ID) =>
    server.request("GET", `/widgets/spaces/${spaceId}`, {
      headers: { "x-widget-token": widgetToken },
    });

  const joinVoice = async (
    userId: string,
    channelId: string,
    joinedAt: number,
  ) => {
    await redis.set(
      `voice:state:${userId}`,
      JSON.stringify({ userId, spaceId: SPACE_ID, channelId, joinedAt }),
    );
    await redis.sadd(`voice:space:${SPACE_ID}:channel:${channelId}`, userId);
  };

  test("a space shows mentions and who is in voice, without hidden channels", async () => {
    await server.pool.query(
      `update space_members set nickname = 'Boss' where "userId" = $1`,
      [USER_IDS.owner],
    );
    await joinVoice(USER_IDS.owner, LOUNGE_CHANNEL_ID, 1);
    await joinVoice(USER_IDS.admin, HIDDEN_VOICE_CHANNEL_ID, 2);
    await addMention(OPEN_CHANNEL_ID, "9015", "Mention");

    const { status, body } = await spaceSummary();
    assert.equal(status, 200);
    assert.equal(body.name, "Test space");
    assert.equal(body.mentionCount, 1);
    assert.equal(body.unreadCount, 1);
    assert.equal(body.voiceMemberCount, 1);
    assert.deepEqual(
      body.voiceChannels.map(
        (channel: { name: string; members: { name: string }[] }) => [
          channel.name,
          channel.members.map((member) => member.name),
        ],
      ),
      [["lounge", ["Boss"]]],
    );

    assert.equal(body.voiceChannels[0].iconEmoji, "🎧");

    await ack(OPEN_CHANNEL_ID, "9015");
    const afterAck = (await spaceSummary()).body;
    assert.equal(afterAck.mentionCount, 0);
    assert.equal(afterAck.unreadCount, 0);
  });

  test("a new message counts as unread unless the channel is muted", async () => {
    await server.pool.query(
      `insert into messages (id, "channelId", "spaceId", "authorId", content)
       values (9016, $1, $2, $3, 'Hello')`,
      [OPEN_CHANNEL_ID, SPACE_ID, USER_IDS.owner],
    );
    await server.pool.query(
      `update channels set "lastMessageId" = 9016 where id = $1`,
      [OPEN_CHANNEL_ID],
    );
    assert.equal((await spaceSummary()).body.unreadCount, 1);

    await server.pool.query(
      `update read_states set "mutedUntil" = now() + interval '1 day'
       where "userId" = $1 and "channelId" = $2`,
      [USER_IDS.member, OPEN_CHANNEL_ID],
    );
    assert.equal((await spaceSummary()).body.unreadCount, 0);
  });

  test("only members can read a space", async () => {
    await server.pool.query(
      `insert into spaces (id, name, "ownerId") values (1500, 'Other', $1)`,
      [USER_IDS.owner],
    );
    assert.equal((await spaceSummary("1500")).status, 404);
    assert.equal(
      (await server.request("GET", `/widgets/spaces/${SPACE_ID}`)).status,
      401,
    );
  });

  test("the inbox hides people the user blocked", async () => {
    await addDirectMessage("2414", "9020", USER_IDS.owner, "Blocked");
    assert.deepEqual(await inboxMessageIds(), ["9020"]);
    await server.pool.query(
      `insert into relationships (id, "userId", "otherUserId", type)
       values (1, $1, $2, $3)`,
      [USER_IDS.member, USER_IDS.owner, RelationshipType.Blocked],
    );
    assert.deepEqual(await inboxMessageIds(), []);
  });

  test("only a valid widget token can mark messages as read", async () => {
    assert.equal((await ack("2411", "9010", "wrong")).status, 401);
    assert.equal((await ack(FOREIGN_DM_CHANNEL_ID, "8002")).status, 403);
  });

  test("logging out turns the widget token off", async () => {
    await server.request("POST", "/auth/logout", { token: sessionToken });
    assert.equal((await upNext(widgetToken)).status, 401);
  });
});
