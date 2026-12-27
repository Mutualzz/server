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

const OTHER_SPACE_ID = "999999";

let server: TestServer;
let token: string;

const savedOrder = async () => {
  const { rows } = await server.pool.query(
    `select "spacePositions"::text[] as positions from user_settings where "userId" = $1`,
    [USER_IDS.outsider],
  );
  return rows[0]?.positions;
};

const join = () =>
  server.request("PUT", `/spaces/${SPACE_ID}/members`, {
    token,
    body: { code: "join123", channelId: OPEN_CHANNEL_ID },
  });

const waitForOrder = async (expected: string[]) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await savedOrder())?.join() === expected.join()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(await savedOrder(), expected);
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into invites (code, type, "spaceId", "channelId", "inviterId")
     values ('join123', 0, $1, $2, $3)`,
    [SPACE_ID, OPEN_CHANNEL_ID, USER_IDS.owner],
  );
  token = (await server.login("outsider")).body.token;
});

after(async () => {
  await server?.stop();
});

describe("space order", () => {
  test("joining a space again lists it once and clears old repeats", async () => {
    await server.pool.query(
      `insert into user_settings ("userId", "spacePositions")
       values ($1, $2::bigint[])
       on conflict ("userId") do update set "spacePositions" = excluded."spacePositions"`,
      [USER_IDS.outsider, [SPACE_ID, OTHER_SPACE_ID, SPACE_ID]],
    );

    assert.equal((await join()).status, 201);
    await waitForOrder([SPACE_ID, OTHER_SPACE_ID]);

    await server.pool.query(
      `update user_settings set "spacePositions" = $2::bigint[] where "userId" = $1`,
      [USER_IDS.outsider, [OTHER_SPACE_ID, SPACE_ID]],
    );
    const left = await server.request(
      "DELETE",
      `/spaces/${SPACE_ID}/members/@me`,
      { token },
    );
    assert.ok(left.status < 300, `leaving returned ${left.status}`);

    assert.equal((await join()).status, 201);
    await waitForOrder([SPACE_ID, OTHER_SPACE_ID]);
  });
});
