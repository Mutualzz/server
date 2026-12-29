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

const MEMBER_JOIN_TYPE = 6;
const SUPPRESS_JOIN_NOTIFICATIONS = 1 << 0;
const SUPPRESS_JOIN_NOTIFICATION_REPLIES = 1 << 3;

let server: TestServer;
const tokens = {} as Record<"owner" | "member" | "outsider" | "leaver", string>;

const updateSpace = (body: Record<string, unknown>) =>
  server.request("PATCH", `/spaces/${SPACE_ID}`, {
    token: tokens.owner,
    body,
  });

const join = (username: "outsider" | "leaver") =>
  server.request("PUT", `/spaces/${SPACE_ID}/members`, {
    token: tokens[username],
    body: { code: "join123", channelId: OPEN_CHANNEL_ID },
  });

const joinMessagesBy = async (userId: string) => {
  const { body } = await server.request(
    "GET",
    `/channels/${OPEN_CHANNEL_ID}/messages`,
    { token: tokens.owner },
  );
  return body.filter(
    (message: { type: number; authorId: string }) =>
      Number(message.type) === MEMBER_JOIN_TYPE &&
      String(message.authorId) === userId,
  );
};

const waitForJoinMessage = async (userId: string) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const [message] = await joinMessagesBy(userId);
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No join message for ${userId}`);
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into invites (code, type, "spaceId", "channelId", "inviterId")
     values ('join123', 0, $1, $2, $3)`,
    [SPACE_ID, OPEN_CHANNEL_ID, USER_IDS.owner],
  );
  for (const username of ["owner", "member", "outsider", "leaver"] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("system channel", () => {
  test("new spaces post join messages in their first text channel", async () => {
    const created = await server.request("POST", "/spaces", {
      token: tokens.owner,
      body: { name: "Fresh space" },
    });
    assert.equal(created.status, 201);

    const { rows } = await server.pool.query(
      `select id from channels where "spaceId" = $1 and type = 0`,
      [created.body.id],
    );
    assert.equal(rows.length, 1);
    assert.equal(String(created.body.systemChannelId), String(rows[0].id));
  });

  test("only text channels of the space can be the system channel", async () => {
    assert.equal(
      (await updateSpace({ systemChannelId: "999999" })).status,
      400,
    );

    const updated = await updateSpace({ systemChannelId: OPEN_CHANNEL_ID });
    assert.equal(updated.status, 200);
    assert.equal(String(updated.body.systemChannelId), OPEN_CHANNEL_ID);

    const member = await server.request("PATCH", `/spaces/${SPACE_ID}`, {
      token: tokens.member,
      body: { systemChannelId: null },
    });
    assert.equal(member.status, 403);
  });

  test("joining posts a join message that its author can't edit", async () => {
    assert.equal((await join("outsider")).status, 201);

    const message = await waitForJoinMessage(USER_IDS.outsider);
    assert.equal(message.content, null);

    const edit = await server.request(
      "PATCH",
      `/channels/${OPEN_CHANNEL_ID}/messages/${message.id}`,
      { token: tokens.outsider, body: { content: "sneaky" } },
    );
    assert.equal(edit.status, 400);

    const reply = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      {
        token: tokens.member,
        body: { content: "👋", repliedToId: message.id },
      },
    );
    assert.equal(reply.status, 201);
  });

  test("the suppress flag stops join messages and unknown bits are dropped", async () => {
    const updated = await updateSpace({
      systemChannelFlags:
        SUPPRESS_JOIN_NOTIFICATIONS | SUPPRESS_JOIN_NOTIFICATION_REPLIES | 64,
    });
    assert.equal(updated.status, 200);
    assert.equal(
      updated.body.systemChannelFlags,
      SUPPRESS_JOIN_NOTIFICATIONS | SUPPRESS_JOIN_NOTIFICATION_REPLIES,
    );

    assert.equal((await join("leaver")).status, 201);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal((await joinMessagesBy(USER_IDS.leaver)).length, 0);
  });

  test("deleting the system channel clears it", async () => {
    assert.equal(
      (await updateSpace({ systemChannelId: HIDDEN_CHANNEL_ID })).status,
      200,
    );

    const deleted = await server.request(
      "DELETE",
      `/channels/${HIDDEN_CHANNEL_ID}`,
      { token: tokens.owner },
    );
    assert.ok(deleted.status < 300);

    for (let attempt = 0; attempt < 50; attempt++) {
      const { rows } = await server.pool.query(
        `select "systemChannelId" from spaces where id = $1`,
        [SPACE_ID],
      );
      if (rows[0].systemChannelId === null) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail("System channel was not cleared");
  });

  test("messages of a deleted user can be removed, not edited", async () => {
    const messageId = "987654321";
    const path = `/channels/${OPEN_CHANNEL_ID}/messages/${messageId}`;
    await server.pool.query(
      `insert into messages (id, "channelId", "spaceId", "authorId", content)
       values ($1, $2, $3, null, 'Left behind')`,
      [messageId, OPEN_CHANNEL_ID, SPACE_ID],
    );

    const edited = await server.request("PATCH", path, {
      token: tokens.owner,
      body: { content: "Mine now" },
    });
    assert.equal(edited.status, 403, JSON.stringify(edited.body));

    const refused = await server.request("DELETE", path, {
      token: tokens.member,
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));

    const deleted = await server.request("DELETE", path, {
      token: tokens.owner,
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    const { rowCount } = await server.pool.query(
      "select 1 from messages where id = $1",
      [messageId],
    );
    assert.equal(rowCount, 0);
  });
});
