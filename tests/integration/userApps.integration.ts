import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ApplicationIntegrationType } from "@mutualzz/types";
import { type GatewayConnection, identify, isEvent } from "./gatewayClient.ts";
import {
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const { SpaceInstall, UserInstall } = ApplicationIntegrationType;
const SPACES_ONLY = [SpaceInstall];
const USER_ONLY = [UserInstall];
const SPACE_AND_USER = [SpaceInstall, UserInstall];
const PUBLIC = "1";

let server: TestServer;
let ownerToken: string;
let memberToken: string;
let botId: string;
let botToken: string;
let member: GatewayConnection;

const isUpdate = isEvent("USER_COMMANDS_UPDATE");

const expectUpdate = async () => {
  const { d } = await member.waitFor(isUpdate);
  assert.deepEqual(d, { applicationId: botId });
};

const expectNoUpdate = () =>
  assert.rejects(member.waitFor(isUpdate, 1000), /Timed out/);

const createApp = async (name: string) => {
  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name },
  });
  const id: string = application.body.id;
  const created = await server.request("POST", `/applications/${id}/bot`, {
    token: ownerToken,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { id, token: created.body.token as string, bot: created.body };
};

const updateBot = async (body: object, id = botId) => {
  const updated = await server.request("PATCH", `/applications/${id}/bot`, {
    token: ownerToken,
    body,
  });
  return updated;
};

const addApp = (token: string, id = botId) =>
  server.request("PUT", `/@me/apps/${id}`, { token });

const removeApp = (token: string, id = botId) =>
  server.request("DELETE", `/@me/apps/${id}`, { token });

const listApps = async (token: string) => {
  const listed = await server.request("GET", "/@me/apps", { token });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  return listed.body.map(
    ({ application }: { application: { id: string } }) => application.id,
  );
};

const register = (names: string[], spaceId?: string) =>
  server.request(
    "PUT",
    `/applications/${botId}${spaceId ? `/spaces/${spaceId}` : ""}/commands`,
    {
      headers: { authorization: `Bot ${botToken}` },
      body: names.map((name) => ({ name, description: `Runs ${name}` })),
    },
  );

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;

  const app = await createApp("Helper");
  botId = app.id;
  botToken = app.token;
  assert.deepEqual(app.bot.integrationTypes, SPACES_ONLY);
  assert.equal(app.bot.userLimit, 1000);
  member = (await identify(server.gatewayUrl, memberToken)).connection;
});

after(async () => {
  await member?.close();
  await server?.stop();
});

describe("user-installed apps", () => {
  test("new apps can only be added to spaces", async () => {
    assert.equal((await addApp(ownerToken)).status, 400);

    assert.equal((await updateBot({ integrationTypes: [] })).status, 400);
    assert.equal((await updateBot({ integrationTypes: [2] })).status, 400);

    const updated = await updateBot({ integrationTypes: SPACE_AND_USER });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.deepEqual(updated.body.integrationTypes, SPACE_AND_USER);
  });

  test("only the owner can add a private app", async () => {
    assert.equal((await addApp(memberToken)).status, 404);

    const added = await addApp(ownerToken);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.application.id, botId);
    assert.equal(added.body.bot.id, botId);
  });

  test("anyone can add a public app, once", async () => {
    await updateBot({ flags: PUBLIC });
    const install = await server.request(
      "GET",
      `/applications/${botId}/install`,
      { token: memberToken },
    );
    assert.deepEqual(install.body.integrationTypes, SPACE_AND_USER);

    assert.equal((await addApp(memberToken)).status, 201);
    await expectUpdate();

    assert.equal((await addApp(memberToken)).status, 200);
    await expectNoUpdate();
    assert.deepEqual(await listApps(memberToken), [botId]);
  });

  test("a user-installed app isn't in the person's spaces", async () => {
    const { rowCount } = await server.pool.query(
      `select 1 from space_members where "userId" = $1`,
      [botId],
    );
    assert.equal(rowCount, 0);

    for (const path of [`/spaces/${SPACE_ID}`, `/spaces/${SPACE_ID}/members`]) {
      const response = await server.request("GET", path, {
        headers: { authorization: `Bot ${botToken}` },
      });
      assert.ok([403, 404].includes(response.status), path);
    }
  });

  test("bots can't manage user-installed apps", async () => {
    for (const [method, path] of [
      ["GET", "/@me/apps"],
      ["PUT", `/@me/apps/${botId}`],
      ["DELETE", `/@me/apps/${botId}`],
    ]) {
      const response = await server.request(method, path, {
        headers: { authorization: `Bot ${botToken}` },
      });
      assert.equal(response.status, 403, `${method} ${path}`);
    }
  });

  test("people hear about new commands of their apps", async () => {
    assert.equal((await register(["remind"])).status, 200);
    await expectUpdate();

    assert.equal((await register(["remind"])).status, 200);
    await expectNoUpdate();
  });

  test("an app with only user installs can't join a space", async () => {
    const add = () =>
      server.request("POST", `/spaces/${SPACE_ID}/bots`, {
        token: ownerToken,
        body: { applicationId: botId, permissions: "0" },
      });

    await updateBot({ integrationTypes: USER_ONLY });
    await expectUpdate();
    assert.equal((await add()).status, 400);

    await updateBot({ integrationTypes: SPACE_AND_USER });
    await expectUpdate();
    assert.equal((await add()).status, 201);

    assert.equal((await register(["cleanup"], SPACE_ID)).status, 200);
    await expectNoUpdate();
  });

  test("removing an app only affects that person", async () => {
    assert.equal((await removeApp(memberToken)).status, 200);
    await expectUpdate();
    assert.equal((await removeApp(memberToken)).status, 404);

    assert.deepEqual(await listApps(memberToken), []);
    assert.deepEqual(await listApps(ownerToken), [botId]);
  });

  test("an app stops at its user install limit", async () => {
    const setLimit = (limit: number) =>
      server.pool.query(
        `update application_bots set "userLimit" = $1 where "applicationId" = $2`,
        [limit, botId],
      );

    await setLimit(1);
    assert.equal((await addApp(memberToken)).status, 400);
    assert.equal((await addApp(ownerToken)).status, 200);

    await setLimit(2);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => addApp(memberToken)),
    );
    assert.deepEqual(
      results.map(({ status }) => status).sort(),
      [200, 200, 200, 200, 201],
    );
    await expectUpdate();
  });

  test("a user can have 100 apps", async () => {
    const seedApps = (count: number) =>
      server.pool.query(
        `with apps as (
           insert into applications (id, name, "ownerId")
           select 900000 + number, 'Filler ' || number, $1
           from generate_series(1, $2::int) as number returning id
         ), bots as (
           insert into application_bots ("applicationId", "tokenHash")
           select id, 'filler-' || id from apps returning "applicationId"
         )
         select count(*) from bots`,
        [USER_IDS.admin, count],
      );
    await seedApps(100);
    await server.pool.query(
      `insert into application_user_installs ("userId", "applicationId")
       select $1, 900000 + number from generate_series(1, 99) as number`,
      [USER_IDS.member],
    );

    const other = await createApp("Other");
    await updateBot({ flags: PUBLIC, integrationTypes: USER_ONLY }, other.id);
    const refused = await addApp(memberToken, other.id);
    assert.equal(refused.status, 400);
    assert.match(JSON.stringify(refused.body), /up to 100 apps/);

    await server.pool.query(
      `delete from application_user_installs
       where "userId" = $1 and "applicationId" = 900001`,
      [USER_IDS.member],
    );
    assert.equal((await addApp(memberToken, other.id)).status, 201);
  });

  test("deleting the application removes it from users", async () => {
    const deleted = await server.request("DELETE", `/applications/${botId}`, {
      token: ownerToken,
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    await member.waitFor(
      (message) =>
        isUpdate(message) &&
        (message.d as { applicationId: string }).applicationId === botId,
    );

    assert.ok(!(await listApps(memberToken)).includes(botId));
    assert.deepEqual(await listApps(ownerToken), []);
  });
});
