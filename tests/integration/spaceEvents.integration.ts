import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { permissionFlags } from "@mutualzz/bitfield";
import {
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

let server: TestServer;
const tokens = {} as Record<"owner" | "admin" | "member" | "outsider", string>;

const VOICE_CHANNEL_ID = "2300";
const HIDDEN_VOICE_CHANNEL_ID = "2301";
const DAY_MS = 24 * 60 * 60 * 1000;

const eventsPath = `/spaces/${SPACE_ID}/events`;

const call = (
  method: string,
  path: string,
  username: keyof typeof tokens,
  body?: object,
) => server.request(method, path, { token: tokens[username], body });

const inDays = (days: number) => new Date(Date.now() + days * DAY_MS);

const externalEvent = (overrides: Record<string, unknown> = {}) => ({
  name: "Movie night",
  description: "Bring snacks",
  startsAt: inDays(1).toISOString(),
  endsAt: new Date(inDays(1).getTime() + 2 * 60 * 60 * 1000).toISOString(),
  entityType: 3,
  location: "The park",
  ...overrides,
});

const voiceEvent = (overrides: Record<string, unknown> = {}) => ({
  name: "Game night",
  startsAt: inDays(2).toISOString(),
  entityType: 2,
  channelId: VOICE_CHANNEL_ID,
  ...overrides,
});

const listIds = async (username: keyof typeof tokens) =>
  (await call("GET", eventsPath, username)).body.map(
    (event: { id: string }) => event.id,
  );

const waitForAudit = async (eventId: string, action: string) => {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { rows } = await server.pool.query(
      `select 1 from space_audit_log where "targetId" = $1 and action = $2`,
      [eventId, action],
    );
    if (rows.length > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 1, $3, 3, 'voice'), ($2, 1, $3, 4, 'hidden-voice')`,
    [VOICE_CHANNEL_ID, HIDDEN_VOICE_CHANNEL_ID, SPACE_ID],
  );
  await server.pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", deny)
     values ($1, $2, $2, $3)`,
    [HIDDEN_VOICE_CHANNEL_ID, SPACE_ID, permissionFlags.ViewChannel],
  );
  for (const username of ["owner", "admin", "member", "outsider"] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("space events", () => {
  test("members without Create Events can't create events", async () => {
    assert.equal(
      (await call("POST", eventsPath, "member", externalEvent())).status,
      403,
    );
    assert.equal((await call("GET", eventsPath, "outsider")).status, 403);
  });

  test("the event shape and start time are checked", async () => {
    assert.equal(
      (await call("POST", eventsPath, "owner", externalEvent({ endsAt: null })))
        .status,
      400,
    );
    assert.equal(
      (
        await call(
          "POST",
          eventsPath,
          "owner",
          externalEvent({ startsAt: inDays(-1).toISOString() }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await call(
          "POST",
          eventsPath,
          "owner",
          voiceEvent({ channelId: "2000" }),
        )
      ).status,
      400,
    );
  });

  test("members see events in channels they can see", async () => {
    const external = await call("POST", eventsPath, "owner", externalEvent());
    assert.equal(external.status, 201);
    assert.equal(external.body.status, 1);
    assert.equal(external.body.creatorId, USER_IDS.owner);

    const hidden = await call(
      "POST",
      eventsPath,
      "admin",
      voiceEvent({ channelId: HIDDEN_VOICE_CHANNEL_ID }),
    );
    assert.equal(hidden.status, 201);

    const memberIds = await listIds("member");
    assert.ok(memberIds.includes(external.body.id));
    assert.ok(!memberIds.includes(hidden.body.id));
    assert.ok((await listIds("admin")).includes(hidden.body.id));
    assert.equal(
      (await call("GET", `${eventsPath}/${hidden.body.id}`, "member")).status,
      404,
    );
    assert.ok(await waitForAudit(external.body.id, "event.create"));
  });

  test("interest toggles and is listed", async () => {
    const created = await call("POST", eventsPath, "owner", voiceEvent());
    const eventPath = `${eventsPath}/${created.body.id}`;

    assert.equal(
      (await call("PUT", `${eventPath}/interested/@me`, "member")).status,
      204,
    );
    const seen = await call("GET", eventPath, "member");
    assert.equal(seen.body.interested, true);
    assert.equal(seen.body.interestedCount, 1);

    const interested = await call("GET", `${eventPath}/interested`, "owner");
    assert.deepEqual(
      interested.body.map((entry: { userId: string }) => entry.userId),
      [USER_IDS.member],
    );
    assert.equal(interested.body[0].user.username, "member");

    await call("DELETE", `${eventPath}/interested/@me`, "member");
    const after = await call("GET", eventPath, "member");
    assert.equal(after.body.interested, false);
    assert.equal(after.body.interestedCount, 0);
  });

  test("only managers change events and statuses follow Discord's rules", async () => {
    const created = await call("POST", eventsPath, "owner", voiceEvent());
    const eventPath = `${eventsPath}/${created.body.id}`;

    assert.equal(
      (await call("PATCH", eventPath, "member", { name: "Mine" })).status,
      403,
    );
    assert.equal(
      (await call("PATCH", eventPath, "owner", { status: 3 })).status,
      400,
    );

    const live = await call("PATCH", eventPath, "owner", { status: 2 });
    assert.equal(live.status, 200);
    assert.equal(live.body.status, 2);
    assert.equal(
      (
        await call("PATCH", eventPath, "owner", {
          startsAt: inDays(3).toISOString(),
        })
      ).status,
      400,
    );

    const ended = await call("PATCH", eventPath, "owner", { status: 3 });
    assert.equal(ended.body.status, 3);
    assert.ok(!(await listIds("member")).includes(created.body.id));
    assert.equal((await call("GET", eventPath, "owner")).status, 404);
  });

  test("ending a repeating event moves it to the next date", async () => {
    const startsAt = inDays(1);
    startsAt.setUTCSeconds(0, 0);
    const weekday = (startsAt.getUTCDay() + 6) % 7;

    const mismatched = await call(
      "POST",
      eventsPath,
      "owner",
      voiceEvent({
        startsAt: startsAt.toISOString(),
        recurrence: {
          frequency: 2,
          byWeekday: [(weekday + 1) % 7],
          timezone: "UTC",
        },
      }),
    );
    assert.equal(mismatched.status, 400);

    const created = await call(
      "POST",
      eventsPath,
      "owner",
      voiceEvent({
        startsAt: startsAt.toISOString(),
        recurrence: { frequency: 2, byWeekday: [weekday], timezone: "UTC" },
      }),
    );
    assert.equal(created.status, 201);
    const eventPath = `${eventsPath}/${created.body.id}`;
    await call("PUT", `${eventPath}/interested/@me`, "member");

    await call("PATCH", eventPath, "owner", { status: 2 });
    const rolled = await call("PATCH", eventPath, "owner", { status: 3 });
    assert.equal(rolled.body.status, 1);
    assert.equal(
      new Date(rolled.body.startsAt).getTime(),
      startsAt.getTime() + 7 * DAY_MS,
    );
    assert.equal(rolled.body.interestedCount, 1);
  });

  test("canceling hides the event and deleting removes it", async () => {
    const canceled = await call("POST", eventsPath, "owner", externalEvent());
    const canceledPath = `${eventsPath}/${canceled.body.id}`;
    assert.equal(
      (await call("PATCH", canceledPath, "admin", { status: 4 })).body.status,
      4,
    );
    assert.ok(!(await listIds("member")).includes(canceled.body.id));

    const deleted = await call("POST", eventsPath, "owner", externalEvent());
    assert.equal(
      (await call("DELETE", `${eventsPath}/${deleted.body.id}`, "owner"))
        .status,
      204,
    );
    assert.ok(!(await listIds("owner")).includes(deleted.body.id));
    assert.ok(await waitForAudit(deleted.body.id, "event.delete"));
  });

  test("a space can have up to 100 upcoming events", async () => {
    const { rows } = await server.pool.query(
      `select count(*)::int as total from space_events
       where "spaceId" = $1 and status in (1, 2)`,
      [SPACE_ID],
    );
    const missing = 100 - rows[0].total;
    for (let index = 0; index < missing; index++)
      await server.pool.query(
        `insert into space_events (id, "spaceId", name, "startsAt", "entityType", "channelId")
         values ($1, $2, 'Filler', now() + interval '1 day', 2, $3)`,
        [String(900_000 + index), SPACE_ID, VOICE_CHANNEL_ID],
      );

    assert.equal(
      (await call("POST", eventsPath, "admin", externalEvent())).status,
      400,
    );
  });
});
