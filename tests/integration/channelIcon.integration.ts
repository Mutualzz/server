import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const SPACE_EMOJI_ID = "7000";
const PERSONAL_EMOJI_ID = "7001";
const SPACE_STICKER_ID = "7002";

let server: TestServer;
const tokens = {} as Record<"owner" | "member", string>;

const createChannel = (
  body: Record<string, unknown>,
  username: keyof typeof tokens = "owner",
) =>
  server.request("POST", "/channels", {
    token: tokens[username],
    body: { name: "icons", type: "0", spaceId: SPACE_ID, ...body },
  });

const updateChannel = (
  body: Record<string, unknown>,
  username: keyof typeof tokens = "owner",
  channelId = OPEN_CHANNEL_ID,
) =>
  server.request("PATCH", `/channels/${channelId}`, {
    token: tokens[username],
    body,
  });

const iconOf = (channel: any) => ({
  icon: channel.icon,
  iconEmojiId: channel.iconEmojiId,
  iconEmojiName: channel.iconEmojiName,
});

const NO_ICON = { icon: null, iconEmojiId: null, iconEmojiName: null };

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into expressions (id, type, name, "assetHash", "authorId", "spaceId")
     values ($1, 0, 'party', 'hash', $4, $5), ($2, 0, 'mine', 'hash', $4, null), ($3, 1, 'sticker', 'hash', $4, $5)`,
    [
      SPACE_EMOJI_ID,
      PERSONAL_EMOJI_ID,
      SPACE_STICKER_ID,
      USER_IDS.owner,
      SPACE_ID,
    ],
  );
  for (const username of ["owner", "member"] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("channel emoji icons", () => {
  test("a channel can be created with a standard or custom emoji", async () => {
    const standard = await createChannel({ iconEmojiName: "🎮" });
    assert.equal(standard.status, 201);
    assert.deepEqual(iconOf(standard.body), {
      ...NO_ICON,
      iconEmojiName: "🎮",
    });

    const custom = await createChannel({ iconEmojiId: SPACE_EMOJI_ID });
    assert.equal(custom.status, 201);
    assert.deepEqual(iconOf(custom.body), {
      ...NO_ICON,
      iconEmojiId: SPACE_EMOJI_ID,
    });
  });

  test("an emoji replaces an image and the other kind of emoji", async () => {
    await server.pool.query(`update channels set icon = 'old' where id = $1`, [
      OPEN_CHANNEL_ID,
    ]);
    const custom = await updateChannel({ iconEmojiId: SPACE_EMOJI_ID });
    assert.equal(custom.status, 200);
    assert.deepEqual(iconOf(custom.body), {
      ...NO_ICON,
      iconEmojiId: SPACE_EMOJI_ID,
    });

    const standard = await updateChannel({
      iconEmojiId: null,
      iconEmojiName: "👍🏽",
    });
    assert.deepEqual(iconOf(standard.body), {
      ...NO_ICON,
      iconEmojiName: "👍🏽",
    });
  });

  test("other edits keep the icon and removing it clears it", async () => {
    await updateChannel({ iconEmojiName: "🎮" });
    const renamed = await updateChannel({ name: "renamed" });
    assert.equal(renamed.body.iconEmojiName, "🎮");

    const removed = await updateChannel({ removeIcon: true });
    assert.equal(removed.status, 200);
    assert.deepEqual(iconOf(removed.body), NO_ICON);
  });

  test("invalid icons are refused", async () => {
    for (const body of [
      { iconEmojiName: "hello" },
      { iconEmojiName: "🎮🎮" },
      { iconEmojiId: PERSONAL_EMOJI_ID },
      { iconEmojiId: SPACE_STICKER_ID },
      { iconEmojiId: "999999" },
      { iconEmojiId: SPACE_EMOJI_ID, iconEmojiName: "🎮" },
    ])
      assert.equal(
        (await updateChannel(body)).status,
        400,
        JSON.stringify(body),
      );
  });

  test("categories can have an icon but threads can't", async () => {
    const category = await createChannel({
      type: "2",
      iconEmojiId: SPACE_EMOJI_ID,
    });
    assert.equal(category.status, 201);
    assert.equal(category.body.iconEmojiId, SPACE_EMOJI_ID);

    await server.pool.query(
      `insert into channels (id, type, "spaceId", "parentId", position, name)
       values ('2500', 5, $1, $2, 0, 'thread')`,
      [SPACE_ID, OPEN_CHANNEL_ID],
    );
    const thread = await updateChannel(
      { iconEmojiName: "🎮" },
      "owner",
      "2500",
    );
    assert.equal(thread.status, 400);
  });

  test("members without Manage Channels can't change it", async () => {
    const response = await updateChannel({ iconEmojiName: "🎮" }, "member");
    assert.equal(response.status, 403);
  });

  test("icon changes show up as one audit log change", async () => {
    await updateChannel({ removeIcon: true });
    await updateChannel({ iconEmojiName: "🚀" });

    const deadline = Date.now() + 5000;
    let changes: unknown = null;
    while (Date.now() < deadline) {
      const result = await server.pool.query(
        `select changes from space_audit_log where action = 'channel.update' order by id desc limit 1`,
      );
      changes = result.rows[0]?.changes;
      if (JSON.stringify(changes)?.includes("🚀")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(changes, [{ key: "icon", old: null, new: "🚀" }]);
  });
});
