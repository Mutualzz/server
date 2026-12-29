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
let ownerToken: string;
let memberToken: string;
let applicationId: string;
let botToken: string;

before(async () => {
  server = await startTestServer();
  await seed(server);

  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Test App" },
  });

  applicationId = application.body.id;
});

after(async () => {
  await server?.stop();
});

const storedHash = async () => {
  const { rows } = await server.pool.query(
    `select "tokenHash" from application_bots where "applicationId" = $1`,
    [applicationId],
  );

  return rows[0]?.tokenHash;
};

const callAsBot = (
  method: string,
  path: string,
  body?: object,
  token = botToken,
) =>
  server.request(method, path, {
    headers: { authorization: `Bot ${token}` },
    body,
  });

describe("bots", () => {
  test("only the owner can create the bot, and only once", async () => {
    const path = `/applications/${applicationId}/bot`;

    const denied = await server.request("POST", path, { token: memberToken });
    assert.equal(denied.status, 404);

    const created = await server.request("POST", path, {
      token: ownerToken,
      body: { name: "Ava" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.ok(created.body.token);
    assert.equal(created.body.tokenHash, undefined);
    assert.equal(created.body.flags, "0");
    assert.notEqual(await storedHash(), created.body.token);

    const { rows } = await server.pool.query(
      `select flags, "globalName", username from users where id = $1`,
      [applicationId],
    );
    assert.equal(rows[0].flags, "128");
    assert.equal(rows[0].globalName, "Ava");
    assert.match(rows[0].username, /^ava\d{4}$/);

    const again = await server.request("POST", path, { token: ownerToken });
    assert.equal(again.status, 400);
  });

  test("resetting the token replaces the old one", async () => {
    const previousHash = await storedHash();
    const reset = await server.request(
      "POST",
      `/applications/${applicationId}/bot/token`,
      { token: ownerToken },
    );
    assert.equal(reset.status, 200);
    assert.notEqual(await storedHash(), previousHash);
    botToken = reset.body.token;
  });

  test("a bot logs in with its token", async () => {
    const self = await callAsBot("GET", "/@me");
    assert.equal(self.status, 200, JSON.stringify(self.body));
    assert.equal(self.body.id, applicationId);

    const wrong = await callAsBot("GET", "/@me", undefined, "wrong");
    assert.equal(wrong.status, 401);

    const asUser = await server.request("GET", "/@me", { token: botToken });
    assert.equal(asUser.status, 401);
  });

  test("routes that aren't on the list are refused", async () => {
    for (const [method, path] of [
      ["GET", "/@me/sessions"],
      ["POST", "/@me/delete"],
      ["POST", "/spaces"],
      ["PUT", `/spaces/${SPACE_ID}/members`],
      ["POST", `/applications/${applicationId}/bot/token`],
      ["GET", "/a-route-that-does-not-exist"],
    ])
      assert.equal((await callAsBot(method, path)).status, 403, path);
  });

  test("a bot can only talk in spaces it is in", async () => {
    const path = `/channels/${OPEN_CHANNEL_ID}/messages`;

    const outside = await callAsBot("POST", path, { content: "hello" });
    assert.ok([403, 404].includes(outside.status), String(outside.status));

    await server.pool.query(
      `insert into space_members ("spaceId", "userId") values ($1, $2)`,
      [SPACE_ID, applicationId],
    );

    const inside = await callAsBot("POST", path, { content: "hello" });
    assert.equal(inside.status, 201, JSON.stringify(inside.body));
  });

  test("the owner customizes the bot", async () => {
    const path = `/applications/${applicationId}/bot`;

    const denied = await server.request("PATCH", `${path}/user`, {
      token: memberToken,
      body: { globalName: "Stolen" },
    });
    assert.equal(denied.status, 404);

    const renamed = await server.request("PATCH", `${path}/user`, {
      token: ownerToken,
      body: { globalName: "Nova" },
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.id, applicationId);
    assert.equal(renamed.body.globalName, "Nova");
    assert.match(renamed.body.username, /^nova\d{4}$/);

    const recased = await server.request("PATCH", `${path}/user`, {
      token: ownerToken,
      body: { globalName: "NOVA!" },
    });
    assert.equal(recased.body.username, renamed.body.username);

    const profile = await server.request("PUT", `${path}/profile`, {
      token: ownerToken,
      body: { bio: "I keep things tidy" },
    });
    assert.equal(profile.status, 200, JSON.stringify(profile.body));
    assert.equal(profile.body.userId, applicationId);

    const owner = await server.request("GET", "/@me", { token: ownerToken });
    assert.notEqual(owner.body.globalName, "Nova");
  });

  test("a bot customizes itself", async () => {
    const updated = await callAsBot("PUT", "/@me/profile", {
      bio: "Updated by the bot",
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.bio, "Updated by the bot");

    const blocks = await callAsBot("PUT", "/@me/profile", {
      blocks: [
        {
          id: "text",
          type: "text",
          x: 0,
          y: 0,
          width: 100,
          height: 100,
          zIndex: 1,
          content: "hello",
        },
      ],
    });
    assert.equal(blocks.status, 400);
    assert.match(JSON.stringify(blocks.body), /Bots can't have/);
  });

  test("a bot registers its commands", async () => {
    const path = `/applications/${applicationId}/commands`;
    const ban = {
      name: "ban",
      description: "Ban someone",
      options: [
        { name: "who", description: "The person", type: 4, required: true },
        { name: "days", description: "How long", type: 1, minValue: 1 },
      ],
    };
    const ping = { name: "ping", description: "Check the bot" };

    const first = await callAsBot("PUT", path, [ban, ping]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.length, 2);
    const banId = first.body.find(
      (command: { name: string }) => command.name === "ban",
    ).id;

    const second = await callAsBot("PUT", path, [
      { ...ban, description: "Ban a member" },
    ]);
    assert.equal(second.body.length, 1);
    assert.equal(second.body[0].id, banId);
    assert.equal(second.body[0].description, "Ban a member");
    assert.equal((await callAsBot("GET", path)).body.length, 1);

    const invalid = await callAsBot("PUT", path, [{ ...ban, name: "Ban" }]);
    assert.equal(invalid.status, 400);

    const asOwner = await server.request("PUT", path, {
      token: ownerToken,
      body: [],
    });
    assert.equal(asOwner.status, 403);
  });

  test("people see the commands they can use in a channel", async () => {
    const everyoneBits = async () => {
      const { rows } = await server.pool.query(
        `select allow from roles where id = $1`,
        [SPACE_ID],
      );
      return BigInt(rows[0].allow);
    };
    const list = async (token: string, channelId = OPEN_CHANNEL_ID) => {
      const listed = await server.request(
        "GET",
        `/channels/${channelId}/commands`,
        { token },
      );
      return {
        status: listed.status,
        bots: listed.body.bots?.map((bot: { id: string }) => bot.id),
        commands: listed.body.commands?.map(
          (command: { name: string; description: string }) =>
            `${command.name}: ${command.description}`,
        ),
      };
    };

    await callAsBot("PUT", `/applications/${applicationId}/commands`, [
      { name: "clean", description: "Global" },
      { name: "ping", description: "Global" },
    ]);
    await callAsBot(
      "PUT",
      `/applications/${applicationId}/spaces/${SPACE_ID}/commands`,
      [{ name: "clean", description: "Space", defaultPermissions: "512" }],
    );

    assert.equal((await list(memberToken)).status, 403);

    const useCommands = 1n << 47n;
    const updated = await server.request(
      "PATCH",
      `/spaces/${SPACE_ID}/roles/${SPACE_ID}`,
      {
        token: ownerToken,
        body: { allow: String((await everyoneBits()) | useCommands) },
      },
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));

    assert.deepEqual(await list(memberToken), {
      status: 200,
      bots: [applicationId],
      commands: ["ping: Global"],
    });
    assert.deepEqual((await list(ownerToken)).commands, [
      "clean: Space",
      "ping: Global",
    ]);
    assert.deepEqual(await list(ownerToken, HIDDEN_CHANNEL_ID), {
      status: 200,
      bots: [],
      commands: [],
    });
  });

  test("only known flags and permissions are saved", async () => {
    const updated = await server.request(
      "PATCH",
      `/applications/${applicationId}/bot`,
      {
        token: ownerToken,
        body: { flags: "7", defaultPermissions: "4611686018427387904" },
      },
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.flags, "3");
    assert.equal(updated.body.defaultPermissions, "0");
  });

  test("message content is hidden without the switch", async () => {
    const path = `/channels/${OPEN_CHANNEL_ID}/messages`;
    const setFlags = (flags: string) =>
      server.request("PATCH", `/applications/${applicationId}/bot`, {
        token: ownerToken,
        body: { flags },
      });
    const send = async (content: string) => {
      const sent = await server.request("POST", path, {
        token: memberToken,
        body: { content },
      });
      assert.equal(sent.status, 201, JSON.stringify(sent.body));
      return sent.body.id as string;
    };
    const readAsBot = async (messageId: string) => {
      const { body } = await callAsBot("GET", path);
      return body.find((message: { id: string }) => message.id === messageId)
        .content;
    };

    const secretId = await send("a secret");
    const mention = `hi <@${applicationId}>`;
    const mentionId = await send(mention);

    await setFlags("1");
    assert.equal(await readAsBot(secretId), "");
    assert.equal(await readAsBot(mentionId), mention);

    const asMember = await server.request("GET", path, { token: memberToken });
    assert.ok(
      asMember.body.some(
        (message: { content: string }) => message.content === "a secret",
      ),
    );

    await setFlags("3");
    assert.equal(await readAsBot(secretId), "a secret");
  });

  test("a member list has no private fields", async () => {
    const members = await server.request("GET", `/spaces/${SPACE_ID}/members`, {
      token: memberToken,
    });
    assert.equal(members.status, 200, JSON.stringify(members.body));
    assert.ok(members.body.length > 0);

    const privateFields = Object.keys(members.body[0].user).filter((field) =>
      /^(age|hash|email|dateOfBirth|discordId|lastSeenAt|restrict|deletion|previousAvatars)/.test(
        field,
      ),
    );
    assert.deepEqual(privateFields, []);
  });

  test("deleting an application deletes its bot", async () => {
    const application = await server.request("POST", "/applications", {
      token: ownerToken,
      body: { name: "Short lived" },
    });
    const path = `/applications/${application.body.id}`;
    await server.request("POST", `${path}/bot`, { token: ownerToken });

    const deleted = await server.request("DELETE", path, { token: ownerToken });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));

    const { rows } = await server.pool.query(
      `select 1 from users where id = $1`,
      [application.body.id],
    );
    assert.equal(rows.length, 0);
  });

  test("a bot joins with its own role and takes it along", async () => {
    const adminToken = (await server.login("admin")).body.token;
    const kickMembers = 512;
    const banMembers = 1024;

    const application = await server.request("POST", "/applications", {
      token: ownerToken,
      body: { name: "Helper" },
    });
    const botId = application.body.id;
    const path = `/applications/${botId}`;
    await server.request("POST", `${path}/bot`, { token: ownerToken });

    const requested = kickMembers | banMembers;
    const install = (token: string, permissions = requested) =>
      server.request("POST", `/spaces/${SPACE_ID}/bots`, {
        token,
        body: { applicationId: botId, permissions: String(permissions) },
      });

    assert.equal((await install(adminToken)).status, 404);

    await server.request("PATCH", `${path}/bot`, {
      token: ownerToken,
      body: { flags: "1", defaultPermissions: String(kickMembers) },
    });
    assert.equal((await install(memberToken)).status, 403);

    const info = await server.request("GET", `${path}/install`, {
      token: memberToken,
    });
    assert.equal(info.body.defaultPermissions, String(kickMembers));

    const added = await install(adminToken);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    assert.equal(added.body.role.allow, String(requested));

    const joined = await server.request("GET", "/spaces", {
      token: adminToken,
    });
    assert.deepEqual(
      joined.body.map((space: { id: string }) => space.id),
      [SPACE_ID],
    );
    assert.equal((await install(adminToken)).status, 400);

    const roleId = added.body.role.id;
    const rolePath = `/spaces/${SPACE_ID}/roles/${roleId}`;
    const stolen = await server.request(
      "PUT",
      `/spaces/${SPACE_ID}/members/${USER_IDS.member}/roles/${roleId}`,
      { token: ownerToken },
    );
    assert.equal(stolen.status, 403);
    const roleDelete = await server.request("DELETE", rolePath, {
      token: ownerToken,
    });
    assert.equal(roleDelete.status, 403);

    const kicked = await server.request(
      "POST",
      `/spaces/${SPACE_ID}/members/${botId}/kick`,
      { token: ownerToken },
    );
    assert.equal(kicked.status, 200, JSON.stringify(kicked.body));

    const { rows } = await server.pool.query(
      `select 1 from roles where id = $1`,
      [roleId],
    );
    assert.equal(rows.length, 0);
  });

  test("a bot with a pending report can't be deleted", async () => {
    await server.pool.query(
      `insert into reports (id, "reporterId", "targetType", "targetId", reason, status)
       values (9000, $1, 'user', $2, 'spam', 'pending')`,
      [USER_IDS.member, applicationId],
    );
    const refused = await server.request(
      "DELETE",
      `/applications/${applicationId}`,
      { token: ownerToken },
    );
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
  });

  test("a disabled owner stops the bot", async () => {
    await server.pool.query(
      `update applications set "ownerId" = 4 where id = $1`,
      [applicationId],
    );
    await server.pool.query(`update users set flags = 8 where id = 4`);

    assert.equal((await callAsBot("GET", "/@me")).status, 401);
  });
});
