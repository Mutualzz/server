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

let server: TestServer;
const tokens = {} as Record<"owner" | "admin" | "member", string>;

const inMinutes = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

const timeout = (
  username: keyof typeof tokens,
  userId: string,
  timeoutUntil: string | null,
) =>
  server.request("PATCH", `/spaces/${SPACE_ID}/members/${userId}/timeout`, {
    token: tokens[username],
    body: { timeoutUntil },
    headers: { "X-Audit-Log-Reason": "Cool down" },
  });

const sendMessage = (username: keyof typeof tokens) =>
  server.request("POST", `/channels/${OPEN_CHANNEL_ID}/messages`, {
    token: tokens[username],
    body: { content: "hello" },
  });

const waitForActions = async (count: number) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { body } = await server.request(
      "GET",
      `/spaces/${SPACE_ID}/audit-log`,
      { token: tokens.owner },
    );
    if (body.entries.length >= count) return body.entries;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Audit log never reached ${count} entries`);
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  tokens.owner = (await server.login("owner")).body.token;
  tokens.admin = (await server.login("admin")).body.token;
  tokens.member = (await server.login("member")).body.token;
});

after(async () => {
  await server?.stop();
});

describe("member timeouts", () => {
  test("a timed out member can read but not send, until it is removed", async () => {
    const timedOut = await timeout("owner", USER_IDS.member, inMinutes(10));
    assert.equal(timedOut.status, 200);
    assert.ok(timedOut.body.timeoutUntil);

    assert.equal((await sendMessage("member")).status, 403);

    const history = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      { token: tokens.member },
    );
    assert.equal(history.status, 200);

    const removed = await timeout("owner", USER_IDS.member, null);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.timeoutUntil, null);
    assert.equal((await sendMessage("member")).status, 201);

    const [removal, applied] = await waitForActions(2);
    assert.equal(applied.action, "member.timeout");
    assert.equal(applied.reason, "Cool down");
    assert.equal(removal.action, "member.timeout_remove");
    assert.equal(removal.changes[0].new, null);
  });

  test("refuses owners, administrators, members without the permission and long timeouts", async () => {
    assert.equal(
      (await timeout("admin", USER_IDS.owner, inMinutes(10))).status,
      403,
    );
    assert.equal(
      (await timeout("owner", USER_IDS.admin, inMinutes(10))).status,
      403,
    );
    assert.equal(
      (await timeout("member", USER_IDS.admin, inMinutes(10))).status,
      403,
    );
    assert.equal(
      (await timeout("owner", USER_IDS.member, inMinutes(29 * 24 * 60))).status,
      400,
    );
    assert.equal(
      (await timeout("owner", USER_IDS.member, inMinutes(-1))).status,
      400,
    );
  });
});
