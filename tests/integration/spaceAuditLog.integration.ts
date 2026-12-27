import { userFlags } from "@mutualzz/bitfield";
import type { APISpaceAuditLogPage } from "@mutualzz/types";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

let server: TestServer;
const tokens = {} as Record<"owner" | "member" | "outsider", string>;

const readAuditLog = (token: string, query = "") =>
  server.request("GET", `/spaces/${SPACE_ID}/audit-log${query}`, { token });

const waitForEntries = async (count: number) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const { body } = await readAuditLog(tokens.owner);
    if ((body as APISpaceAuditLogPage).entries.length >= count)
      return body as APISpaceAuditLogPage;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Audit log never reached ${count} entries`);
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(`update users set flags = $1 where id = $2`, [
    userFlags.Staff,
    USER_IDS.outsider,
  ]);
  tokens.owner = (await server.login("owner")).body.token;
  tokens.member = (await server.login("member")).body.token;
  tokens.outsider = (await server.login("outsider")).body.token;
});

after(async () => {
  await server?.stop();
});

describe("space audit log", () => {
  test("records role changes and kicks with their reasons", async () => {
    const created = await server.request("PUT", `/spaces/${SPACE_ID}/roles`, {
      token: tokens.owner,
      headers: { "X-Audit-Log-Reason": encodeURIComponent("Mod team role") },
    });
    assert.equal(created.status, 200);

    const renamed = await server.request(
      "PATCH",
      `/spaces/${SPACE_ID}/roles/${created.body.id}`,
      { token: tokens.owner, body: { name: "Moderators" } },
    );
    assert.equal(renamed.status, 200);

    const kicked = await server.request(
      "POST",
      `/spaces/${SPACE_ID}/members/${USER_IDS.member}/kick`,
      { token: tokens.owner, headers: { "X-Audit-Log-Reason": "Spam" } },
    );
    assert.equal(kicked.status, 200);

    const page = await waitForEntries(3);
    const [kick, update, create] = page.entries;

    assert.equal(kick.action, "member.kick");
    assert.equal(kick.targetId, USER_IDS.member);
    assert.equal(kick.reason, "Spam");

    assert.equal(update.action, "role.update");
    assert.deepEqual(update.changes, [
      { key: "name", old: "New Role", new: "Moderators" },
    ]);

    assert.equal(create.action, "role.create");
    assert.equal(create.reason, "Mod team role");

    const userIds = page.users.map((user) => String(user.id)).sort();
    assert.deepEqual(userIds, [USER_IDS.owner, USER_IDS.member].sort());
    assert.equal(page.hasMore, false);
  });

  test("filters by action and pages with before", async () => {
    const filtered = await readAuditLog(tokens.owner, "?action=member.kick");
    assert.equal(filtered.status, 200);
    assert.equal(filtered.body.entries.length, 1);

    const first = await readAuditLog(tokens.owner, "?limit=1");
    assert.equal(first.body.hasMore, true);
    const next = await readAuditLog(
      tokens.owner,
      `?limit=1&before=${first.body.entries[0].id}`,
    );
    assert.equal(next.body.entries[0].action, "role.update");
  });

  test("needs View Audit Log unless the reader is staff", async () => {
    await server.pool.query(
      `insert into space_members ("spaceId", "userId") values ($1, $2)`,
      [SPACE_ID, USER_IDS.member],
    );
    await server.pool.query(
      `insert into space_member_roles ("spaceId", "userId", "roleId") values ($1, $2, $1)`,
      [SPACE_ID, USER_IDS.member],
    );

    const member = await readAuditLog(tokens.member);
    assert.equal(member.status, 403);

    const staff = await readAuditLog(tokens.outsider);
    assert.equal(staff.status, 200);
    assert.equal(staff.body.entries.length, 3);
  });
});
