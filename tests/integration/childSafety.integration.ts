import { userFlags } from "@mutualzz/bitfield";
import type {
  APIChildSafetyIncident,
  APIChildSafetyIncidentDetail,
  APILinkSignal,
} from "@mutualzz/types";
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

const INCIDENT_ID = "9000";

let server: TestServer;
const tokens = {} as Record<"staff" | "member", string>;

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(`update users set flags = $1 where id = $2`, [
    userFlags.Staff,
    USER_IDS.admin,
  ]);

  await server.pool.query(
    `insert into child_safety_incidents
       (id, "userId", "ipAddress", "uploadedAt", filename, "mimeType", sha256, route,
        "spaceId", "channelId", detector, "isTest", "quarantineKey", "ncmecStatus", "ncmecAttempts", "lastError")
     values ($1, $2, '203.0.113.9', now(), 'upload.png', 'image/png', 'abc', '/channels/2000/messages',
        $3, $4, 'arachnid', true, 'incidents/9000', 'failed', 8, 'NCMEC submit failed')`,
    [INCIDENT_ID, USER_IDS.member, SPACE_ID, OPEN_CHANNEL_ID],
  );
  await server.pool.query(
    `insert into invites (code, type, "spaceId", "inviterId", uses) values ('abc123', 0, $1, $2, 4)`,
    [SPACE_ID, USER_IDS.owner],
  );
  await server.pool.query(
    `insert into messages (id, "authorId", "channelId", "spaceId", attachments)
     values (5000, $1, $2, $3, '[{"id":"1"}]'::jsonb)`,
    [USER_IDS.member, OPEN_CHANNEL_ID, SPACE_ID],
  );

  tokens.staff = (await server.login("admin")).body.token;
  tokens.member = (await server.login("member")).body.token;
});

after(async () => {
  await server?.stop();
});

describe("staff child-safety routes", () => {
  test("non-staff can't list incidents", async () => {
    const response = await server.request("GET", "/staff/child-safety", {
      token: tokens.member,
    });
    assert.equal(response.status, 403);
  });

  test("staff see the incident with its uploader", async () => {
    const response = await server.request("GET", "/staff/child-safety", {
      token: tokens.staff,
    });
    assert.equal(response.status, 200);
    const incidents = response.body as APIChildSafetyIncident[];
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].id, INCIDENT_ID);
    assert.equal(incidents[0].user?.username, "member");
    assert.equal(incidents[0].quarantined, true);
  });

  test("the detail page builds the space review", async () => {
    const response = await server.request(
      "GET",
      `/staff/child-safety/${INCIDENT_ID}`,
      { token: tokens.staff },
    );
    assert.equal(response.status, 200);
    const { spaceReview } = response.body as APIChildSafetyIncidentDetail;

    assert.equal(spaceReview?.space?.id, SPACE_ID);
    assert.equal(spaceReview?.space?.lockedDown, false);
    assert.equal(spaceReview?.owner?.username, "owner");
    assert.deepEqual(
      spaceReview?.moderators.map((user) => user.username),
      ["admin"],
    );
    assert.deepEqual(
      spaceReview?.inviteCreators.map((row) => [row.user.username, row.uses]),
      [["owner", 4]],
    );
    assert.deepEqual(
      spaceReview?.recentUploaders.map((row) => [
        row.user.username,
        row.messages,
      ]),
      [["member", 1]],
    );
    assert.deepEqual(
      spaceReview?.membersWithIncidents.map((row) => [
        row.user.username,
        row.incidents,
      ]),
      [["member", 1]],
    );
  });

  test("staff can place a legal hold, only founders can clear it", async () => {
    const placed = await server.request(
      "PUT",
      `/staff/child-safety/${INCIDENT_ID}/legal-hold`,
      {
        token: tokens.staff,
        body: { legalHold: true, reason: "Preservation request 42" },
      },
    );
    assert.equal(placed.status, 200);
    assert.equal((placed.body as APIChildSafetyIncident).legalHold, true);

    const cleared = await server.request(
      "PUT",
      `/staff/child-safety/${INCIDENT_ID}/legal-hold`,
      {
        token: tokens.staff,
        body: { legalHold: false, reason: "Request withdrawn" },
      },
    );
    assert.equal(cleared.status, 403);
  });

  test("a failed report can be queued again", async () => {
    const response = await server.request(
      "POST",
      `/staff/child-safety/${INCIDENT_ID}/retry`,
      { token: tokens.staff, body: {} },
    );
    assert.equal(response.status, 200);
    const incident = response.body as APIChildSafetyIncident;
    assert.equal(incident.ncmecStatus, "pending");
    assert.equal(incident.ncmecAttempts, 0);
  });

  test("an account with an incident can't be re-enabled", async () => {
    const response = await server.request(
      "PATCH",
      `/staff/users/${USER_IDS.member}/disabled`,
      {
        token: tokens.staff,
        body: { disabled: false, reason: "Looks fine" },
      },
    );
    assert.equal(response.status, 403);
  });
});

const SNOWFLAKE_EPOCH = 1735737360000n;

describe("link signals", () => {
  const alerts: string[] = [];
  let computeLinkSignals: (
    alert: (subjectType: string, subjectId: string) => Promise<unknown>,
  ) => Promise<number>;

  let stopDatabase: (() => Promise<void>) | undefined;

  after(async () => {
    await stopDatabase?.();
  });

  const recordAlert = async (subjectType: string, subjectId: string) => {
    alerts.push(`${subjectType}:${subjectId}`);
  };

  before(async () => {
    const firstId = (BigInt(Date.now()) - SNOWFLAKE_EPOCH) << 22n;

    for (let i = 0; i < 60; i++)
      await server.pool.query(
        `insert into messages (id, "authorId", "channelId", "spaceId", content)
         values ($1, $2, $3, $4, $5)`,
        [
          String(firstId + BigInt(i)),
          USER_IDS.member,
          OPEN_CHANNEL_ID,
          SPACE_ID,
          i < 40 ? `https://mega.nz/file/pack${i}` : `hello there ${i}`,
        ],
      );

    for (let i = 0; i < 12; i++)
      await server.pool.query(
        `insert into posts (id, "authorId", content) values ($1, $2, $3)`,
        [
          String(firstId + 1000n + BigInt(i)),
          USER_IDS.owner,
          i < 8 ? `<https://gofile.io/d/drop${i}>` : `a normal post ${i}`,
        ],
      );

    Object.assign(process.env, server.env);
    const database = await import("../../src/database/index.ts");
    await database.startDatabase();
    stopDatabase = database.closeDatabase;
    ({ computeLinkSignals } = await import("../../src/util/linkSignals.ts"));
  });

  test("the job flags the space and the post author and alerts once", async () => {
    assert.equal(await computeLinkSignals(recordAlert), 2);
    assert.deepEqual(alerts.sort(), [
      `space:${SPACE_ID}`,
      `user:${USER_IDS.owner}`,
    ]);

    alerts.length = 0;
    await computeLinkSignals(recordAlert);
    assert.deepEqual(alerts, []);
  });

  test("non-staff can't list link signals", async () => {
    const response = await server.request(
      "GET",
      "/staff/child-safety/link-signals",
      { token: tokens.member },
    );
    assert.equal(response.status, 403);
  });

  test("staff see the flagged space with counts and domains only", async () => {
    const response = await server.request(
      "GET",
      "/staff/child-safety/link-signals?type=space",
      { token: tokens.staff },
    );
    assert.equal(response.status, 200);
    const [signal] = response.body as APILinkSignal[];
    assert.equal(signal.subjectId, SPACE_ID);
    assert.equal(signal.space?.id, SPACE_ID);
    assert.equal(signal.bareLinkCount, 40);
    assert.ok(signal.total >= 60);
    assert.equal(signal.authors, 1);
    assert.deepEqual(signal.topDomains, [{ domain: "mega.nz", count: 40 }]);
    assert.equal(signal.flagged, true);
    assert.equal(signal.reviewedAt, null);
  });

  test("staff see the flagged post author", async () => {
    const response = await server.request(
      "GET",
      "/staff/child-safety/link-signals?type=user",
      { token: tokens.staff },
    );
    assert.equal(response.status, 200);
    const [signal] = response.body as APILinkSignal[];
    assert.equal(signal.user?.username, "owner");
    assert.equal(signal.total, 12);
    assert.equal(signal.bareLinkCount, 8);
    assert.equal(signal.authors, null);
  });

  test("a subject without a signal returns null", async () => {
    const response = await server.request(
      "GET",
      `/staff/child-safety/link-signals/user/${USER_IDS.outsider}`,
      { token: tokens.staff },
    );
    assert.equal(response.status, 200);
    assert.equal(response.body, null);
  });

  test("reviewing keeps the next run quiet", async () => {
    const response = await server.request(
      "PUT",
      `/staff/child-safety/link-signals/space/${SPACE_ID}/review`,
      { token: tokens.staff, body: {} },
    );
    assert.equal(response.status, 200);
    const signal = response.body as APILinkSignal;
    assert.notEqual(signal.reviewedAt, null);
    assert.equal(signal.reviewedBy?.username, "admin");

    alerts.length = 0;
    await computeLinkSignals(recordAlert);
    assert.deepEqual(alerts, []);

    const reviewed = await server.request(
      "GET",
      `/staff/child-safety/link-signals/space/${SPACE_ID}`,
      { token: tokens.staff },
    );
    assert.notEqual((reviewed.body as APILinkSignal).reviewedAt, null);
  });
});
