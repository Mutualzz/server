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
const tokens = {} as Record<"owner" | "admin" | "member" | "outsider", string>;

const followsPath = `/spaces/${SPACE_ID}/members/@me/channel-follows`;

const getFollows = (username: keyof typeof tokens) =>
  server.request("GET", followsPath, { token: tokens[username] });

const patchFollows = (
  username: keyof typeof tokens,
  body: Record<string, unknown>,
) => server.request("PATCH", followsPath, { token: tokens[username], body });

const sendAsOwner = (content: string) =>
  server.request("POST", `/channels/${OPEN_CHANNEL_ID}/messages`, {
    token: tokens.owner,
    body: { content },
  });

const mentionCount = async (userId: string) => {
  const result = await server.pool.query(
    `select "mentionCount" from read_states where "userId" = $1 and "channelId" = $2`,
    [userId, OPEN_CHANNEL_ID],
  );
  return Number(result.rows[0]?.mentionCount ?? 0);
};

const waitForMentionCount = async (userId: string, expected: number) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await mentionCount(userId)) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(await mentionCount(userId), expected);
};

const followOf = (body: any, channelId: string) =>
  body.follows.find((follow: any) => follow.channelId === channelId)?.followed;

before(async () => {
  server = await startTestServer();
  await seed(server);
  for (const username of ["owner", "admin", "member", "outsider"] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("channel follows", () => {
  test("everyone starts with all channels shown and no follows", async () => {
    const response = await getFollows("member");
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, {
      spaceId: SPACE_ID,
      hideUnfollowed: false,
      follows: [],
    });
  });

  test("non-members can't read or change follows", async () => {
    assert.equal((await getFollows("outsider")).status, 403);
    assert.equal(
      (await patchFollows("outsider", { hideUnfollowed: true })).status,
      403,
    );
  });

  test("channels from other spaces are refused", async () => {
    const response = await patchFollows("member", {
      follows: [{ channelId: "999999", followed: true }],
    });
    assert.equal(response.status, 400);
  });

  test("hiding unfollowed channels the first time follows every channel", async () => {
    const response = await patchFollows("member", { hideUnfollowed: true });
    assert.equal(response.status, 200);
    assert.equal(response.body.hideUnfollowed, true);
    assert.equal(followOf(response.body, OPEN_CHANNEL_ID), true);
    assert.equal(followOf(response.body, HIDDEN_CHANNEL_ID), true);
  });

  test("a mention in a hidden channel counts, @everyone doesn't", async () => {
    const unfollowed = await patchFollows("member", {
      follows: [{ channelId: OPEN_CHANNEL_ID, followed: false }],
    });
    assert.equal(unfollowed.status, 200);
    assert.equal(followOf(unfollowed.body, OPEN_CHANNEL_ID), false);

    assert.equal((await sendAsOwner("@everyone hello")).status, 201);
    await waitForMentionCount(USER_IDS.admin, 1);
    assert.equal(await mentionCount(USER_IDS.member), 0);

    assert.equal(
      (await sendAsOwner(`<@${USER_IDS.member}> hello`)).status,
      201,
    );
    await waitForMentionCount(USER_IDS.member, 1);
  });

  test("removing a follow row leaves the channel hidden", async () => {
    const response = await patchFollows("member", {
      follows: [{ channelId: OPEN_CHANNEL_ID, followed: null }],
    });
    assert.equal(response.status, 200);
    assert.equal(followOf(response.body, OPEN_CHANNEL_ID), undefined);

    assert.equal((await sendAsOwner("@everyone again")).status, 201);
    await waitForMentionCount(USER_IDS.admin, 2);
    assert.equal(await mentionCount(USER_IDS.member), 1);
  });

  test("showing all channels again brings back notifications and keeps the follows", async () => {
    const response = await patchFollows("member", { hideUnfollowed: false });
    assert.equal(response.status, 200);
    assert.equal(response.body.hideUnfollowed, false);
    assert.equal(followOf(response.body, HIDDEN_CHANNEL_ID), true);

    assert.equal((await sendAsOwner("@everyone back")).status, 201);
    await waitForMentionCount(USER_IDS.member, 2);
  });
});
