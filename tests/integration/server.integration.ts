import { RelationshipType } from "@mutualzz/types";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  HIDDEN_CHANNEL_ID,
  OPEN_CHANNEL_ID,
  PASSWORD,
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

let server: TestServer;
const tokens = {} as Record<keyof typeof USER_IDS, string>;

const usernames = Object.keys(USER_IDS) as (keyof typeof USER_IDS)[];

const sendMessage = (
  username: keyof typeof USER_IDS,
  channelId: string,
  content = "hello",
) =>
  server.request("POST", `/channels/${channelId}/messages`, {
    token: tokens[username],
    body: { content },
  });

const countMessages = async (messageId: string) => {
  const { rows } = await server.pool.query(
    "select count(*)::int as count from messages where id = $1",
    [messageId],
  );
  return rows[0].count as number;
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  for (const username of usernames)
    tokens[username] = (await server.login(username)).body.token;
});

after(() => server?.stop());

test("minimum versions are public and ignore invalid values", async () => {
  const response = await server.request("GET", "/client-versions");
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    desktop: { minimum: "6.30.0" },
    desktopRust: { minimum: "7.0.0-beta.2" },
    mobile: { minimum: null },
  });
});

describe("unseen changelogs", () => {
  const DESKTOP_CHANGELOG_ID = "9100";
  const RUST_CHANGELOG_ID = "9101";

  const unseen = (platform: string, version: string) =>
    server.request(
      "GET",
      `/changelogs/unseen?platform=${platform}&version=${version}`,
      { token: tokens.member },
    );

  before(async () => {
    await server.pool.query(
      `insert into changelogs (id, title, body, "authorId", "desktopVersion", "desktopRustVersion")
       values ($1, 'Classic', 'body', $3, '6.30.0', null),
              ($2, 'New app', 'body', $3, null, '7.0.0-beta.2')`,
      [DESKTOP_CHANGELOG_ID, RUST_CHANGELOG_ID, USER_IDS.owner],
    );
  });

  test("the Rust app only gets changelogs aimed at its own versions", async () => {
    const rust = await unseen("desktopRust", "7.0.0-beta.3");
    assert.equal(rust.status, 200);
    assert.equal(rust.body?.id, RUST_CHANGELOG_ID);
    assert.equal(rust.body?.desktopRustVersion, "7.0.0-beta.2");

    const classic = await unseen("desktop", "7.0.0");
    assert.equal(classic.status, 200);
    assert.equal(classic.body?.id, DESKTOP_CHANGELOG_ID);
  });

  test("an older beta does not see a later beta's changelog", async () => {
    const response = await unseen("desktopRust", "7.0.0-beta.1");
    assert.equal(response.status, 200);
    assert.equal(response.body, null);
  });
});

describe("logging in", () => {
  test("the right password gives a working token", async () => {
    const response = await server.request("GET", "/@me", {
      token: tokens.member,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.id, USER_IDS.member);
    assert.ok(!("hash" in response.body));
  });

  test("a wrong password is refused", async () => {
    const response = await server.login("member", "wrong");
    assert.equal(response.status, 400);
    assert.equal(response.body.token, undefined);
  });

  test("an unknown account and a wrong password look the same", async () => {
    const unknown = await server.login("nobody", "wrong");
    const wrong = await server.login("member", "wrong");
    assert.equal(unknown.status, wrong.status);
    assert.deepEqual(unknown.body, wrong.body);
  });

  test("a missing or changed token is refused", async () => {
    const changed = `${tokens.member.slice(0, -2)}xx`;
    assert.equal((await server.request("GET", "/@me")).status, 401);
    assert.equal(
      (await server.request("GET", "/@me", { token: changed })).status,
      401,
    );
  });

  test("logging out ends the session", async () => {
    const { token } = (await server.login("outsider")).body;
    await server.request("POST", "/auth/logout", { token });
    assert.equal((await server.request("GET", "/@me", { token })).status, 401);
  });
});

describe("channel access", () => {
  const expected = {
    owner: { open: true, hidden: true },
    admin: { open: true, hidden: true },
    member: { open: true, hidden: false },
    outsider: { open: false, hidden: false },
  };

  for (const [username, access] of Object.entries(expected))
    for (const [channel, channelId] of [
      ["open", OPEN_CHANNEL_ID],
      ["hidden", HIDDEN_CHANNEL_ID],
    ] as const) {
      const allowed = access[channel];
      const name = username as keyof typeof expected;

      test(`${name} ${allowed ? "can" : "can't"} read the ${channel} channel`, async () => {
        const response = await server.request(
          "GET",
          `/channels/${channelId}/messages`,
          { token: tokens[name] },
        );
        assert.equal(response.status, allowed ? 200 : 403);
      });

      test(`${name} ${allowed ? "can" : "can't"} write in the ${channel} channel`, async () => {
        const response = await sendMessage(name, channelId);
        assert.equal(response.status, allowed ? 201 : 403);
      });
    }
});

describe("messages", () => {
  test("mentions can tell a deleted account from a hidden one", async () => {
    const [visibleId, hiddenId, deletedId] = [
      "262977361824317441",
      "262977361824317442",
      "262977361824317443",
    ];
    for (const id of [visibleId, hiddenId, deletedId])
      await server.pool.query(
        `insert into users (id, username, email, "accentColor", "defaultAvatar", "dateOfBirth", hash)
         values ($1, $2, $3, '#ffffff', '{"type":0}', '2000-01-01', '!')`,
        [id, `mentioned${id}`, `${id}@example.com`],
      );
    await server.pool.query(
      `insert into relationships (id, "userId", "otherUserId", type) values (1, $1, $2, $3)`,
      [hiddenId, USER_IDS.member, RelationshipType.Blocked],
    );
    await server.pool.query("delete from users where id = $1", [deletedId]);

    const { status, body } = await server.request("POST", "/links/resolve", {
      token: tokens.member,
      body: {
        postIds: [],
        usernames: [visibleId, hiddenId, deletedId, "nobody"],
      },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(
      body.users.map((user: { id: string }) => user.id),
      [visibleId],
    );
    assert.deepEqual(body.deletedUserIds, [deletedId]);
  });

  test("a sent message is saved", async () => {
    const { body } = await sendMessage("member", OPEN_CHANNEL_ID, "saved");
    assert.equal(body.content, "saved");
    assert.equal(await countMessages(body.id), 1);
  });

  test("a member can't delete someone else's message", async () => {
    const { body } = await sendMessage("owner", OPEN_CHANNEL_ID);
    const response = await server.request(
      "DELETE",
      `/channels/${OPEN_CHANNEL_ID}/messages/${body.id}`,
      { token: tokens.member },
    );
    assert.equal(response.status, 403);
    assert.equal(await countMessages(body.id), 1);
  });

  test("a member can't edit someone else's message", async () => {
    const { body } = await sendMessage("owner", OPEN_CHANNEL_ID, "original");
    const response = await server.request(
      "PATCH",
      `/channels/${OPEN_CHANNEL_ID}/messages/${body.id}`,
      { token: tokens.member, body: { content: "changed" } },
    );
    assert.equal(response.status, 403);
    const { rows } = await server.pool.query(
      "select content from messages where id = $1",
      [body.id],
    );
    assert.equal(rows[0].content, "original");
  });

  test("a member can delete their own message", async () => {
    const { body } = await sendMessage("member", OPEN_CHANNEL_ID);
    const response = await server.request(
      "DELETE",
      `/channels/${OPEN_CHANNEL_ID}/messages/${body.id}`,
      { token: tokens.member },
    );
    assert.equal(response.status, 200);
    assert.equal(await countMessages(body.id), 0);
  });

  test("an admin can delete a member's message", async () => {
    const { body } = await sendMessage("member", OPEN_CHANNEL_ID);
    const response = await server.request(
      "DELETE",
      `/channels/${OPEN_CHANNEL_ID}/messages/${body.id}`,
      { token: tokens.admin },
    );
    assert.equal(response.status, 200);
    assert.equal(await countMessages(body.id), 0);
  });

  test("deleting a message with a file queues the file for deletion", async () => {
    const { body } = await sendMessage("member", OPEN_CHANNEL_ID);
    await server.pool.query(
      "update messages set attachments = $2 where id = $1",
      [
        body.id,
        JSON.stringify([
          {
            id: "1",
            url: `https://cdn.mutualzz.com/attachments/${body.id}/1_a.png`,
            contentType: "image/png",
          },
        ]),
      ],
    );
    await server.request(
      "DELETE",
      `/channels/${OPEN_CHANNEL_ID}/messages/${body.id}`,
      { token: tokens.member },
    );
    const { rows } = await server.pool.query(
      `select "folderId"::text from storage_deletions`,
    );
    assert.deepEqual(rows, [{ folderId: body.id }]);
  });
});

describe("deleting an account", () => {
  const deleteAccount = (password: string) =>
    server.request("POST", "/@me/delete", {
      token: tokens.leaver,
      body: { confirmUsername: "leaver", password },
    });

  const isScheduled = async () => {
    const { rows } = await server.pool.query(
      `select "deletionScheduledAt" is not null as scheduled from users where id = $1`,
      [USER_IDS.leaver],
    );
    return rows[0].scheduled as boolean;
  };

  test("needs the right password", async () => {
    assert.equal((await deleteAccount("wrong")).status, 400);
    assert.equal(await isScheduled(), false);
  });

  test("schedules the deletion and ends the session", async () => {
    assert.equal((await deleteAccount(PASSWORD)).status, 200);
    assert.equal(await isScheduled(), true);
    const response = await server.request("GET", "/@me", {
      token: tokens.leaver,
    });
    assert.equal(response.status, 401);
  });

  test("logging in again cancels it", async () => {
    const { body } = await server.login("leaver");
    assert.equal(body.deletionCancelled, true);
    assert.equal(await isScheduled(), false);
    const response = await server.request("GET", "/@me", { token: body.token });
    assert.equal(response.status, 200);
  });
});
