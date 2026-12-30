import { permissionFlags } from "@mutualzz/bitfield";
import {
  ApplicationIntegrationType,
  ButtonStyle,
  ComponentType,
  InteractionContextType,
  InteractionType,
} from "@mutualzz/types";
import Redis from "ioredis";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  type GatewayConnection,
  type GatewayMessage,
  identify,
  isEvent,
} from "./gatewayClient.ts";
import {
  HIDDEN_CHANNEL_ID,
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const { SpaceInstall, UserInstall } = ApplicationIntegrationType;
const {
  ManageMessages,
  MentionEveryone,
  ReadMessageHistory,
  SendMessages,
  UseApplicationCommands,
  UseExternalApps,
  ViewChannel,
} = permissionFlags;

const EVERYONE_BITS =
  ViewChannel |
  SendMessages |
  ReadMessageHistory |
  UseApplicationCommands |
  UseExternalApps;
const EPHEMERAL = "1";
const FROM_MEMBER = { [UserInstall]: USER_IDS.member };
const BUTTON = [
  {
    type: ComponentType.Button,
    style: ButtonStyle.Primary,
    label: "Again",
    customId: "again",
  },
];

let server: TestServer;
let redis: Redis;
let ownerToken: string;
let memberToken: string;
let botId: string;
let botHeaders: Record<string, string>;
let bot: GatewayConnection;
let member: GatewayConnection;

const asBot = (method: string, path: string, body?: object) =>
  server.request(method, path, { headers: botHeaders, body });

let remindId: string | null = null;

const register = (commands: object[]) => {
  remindId = null;
  return asBot("PUT", `/applications/${botId}/commands`, commands);
};

const registerOne = async () => {
  if (remindId) return remindId;

  const saved = await register([
    { name: "remind", description: "Reminds you" },
  ]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const id: string = saved.body[0].id;
  remindId = id;
  return id;
};

const setEveryone = async (bits: bigint) => {
  const updated = await server.request(
    "PATCH",
    `/spaces/${SPACE_ID}/roles/${SPACE_ID}`,
    { token: ownerToken, body: { allow: bits.toString() } },
  );
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
};

const updateBot = async (body: object) => {
  const updated = await server.request("PATCH", `/applications/${botId}/bot`, {
    token: ownerToken,
    body,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
};

const setInstalled = (isInstalled: boolean) =>
  server.pool.query(
    isInstalled
      ? `insert into application_user_installs ("userId", "applicationId")
         values ($1, $2) on conflict do nothing`
      : `delete from application_user_installs
         where "userId" = $1 and "applicationId" = $2`,
    [USER_IDS.member, botId],
  );

const list = async (token = memberToken, channelId = OPEN_CHANNEL_ID) => {
  const { status, body } = await server.request(
    "GET",
    `/channels/${channelId}/commands`,
    { token },
  );
  return {
    status,
    names: body.commands?.map((command: { name: string }) => command.name),
    bots: body.bots?.map((app: { id: string }) => app.id),
  };
};

const run = (commandId: string, token = memberToken) =>
  server.request("POST", `/channels/${OPEN_CHANNEL_ID}/interactions`, {
    token,
    body: { commandId },
  });

const received = async (id: string) =>
  (
    await bot.waitFor(
      (message: GatewayMessage) =>
        isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
    )
  ).d;

const start = async (commandId: string) => {
  const started = await run(commandId);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return received(started.body.id);
};

const reply = (token: string, body: object) =>
  asBot("POST", `/interactions/${token}/replies`, body);

const postReply = async (body: object = { content: "Done" }) => {
  const { token } = await start(await registerOne());
  const sent = await reply(token, body);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return { token, message: sent.body };
};

const click = (messageId: string, token: string) =>
  server.request(
    "POST",
    `/channels/${OPEN_CHANNEL_ID}/messages/${messageId}/interactions`,
    { token, body: { customId: "again" } },
  );

const findMessage = async (messageId: string) => {
  const { body } = await server.request(
    "GET",
    `/channels/${OPEN_CHANNEL_ID}/messages`,
    { token: ownerToken },
  );
  return body.find(({ id }: { id: string }) => id === messageId);
};

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Helper" },
  });
  botId = application.body.id;
  const created = await server.request("POST", `/applications/${botId}/bot`, {
    token: ownerToken,
  });
  botHeaders = { authorization: `Bot ${created.body.token}` };
  await updateBot({ integrationTypes: [SpaceInstall, UserInstall] });
  await setEveryone(EVERYONE_BITS);
  bot = (await identify(server.gatewayUrl, `Bot ${created.body.token}`))
    .connection;
  member = (await identify(server.gatewayUrl, memberToken)).connection;
});

beforeEach(async () => {
  const limits = await redis.keys("rl:*");
  if (limits.length > 0) await redis.del(...limits);
  await setInstalled(true);
});

after(async () => {
  await bot?.close();
  await member?.close();
  redis?.disconnect();
  await server?.stop();
});

describe("commands of user-installed apps", () => {
  test("only the person with the app sees its commands", async () => {
    const commandId = await registerOne();

    assert.deepEqual(await list(), {
      status: 200,
      names: ["remind"],
      bots: [botId],
    });
    assert.deepEqual((await list(ownerToken)).names, []);
    assert.equal((await run(commandId, ownerToken)).status, 404);
    assert.equal((await list(memberToken, HIDDEN_CHANNEL_ID)).status, 403);
  });

  test("the app answers without being in the space", async () => {
    const interaction = await start(await registerOne());
    assert.equal(interaction.context, InteractionContextType.Space);
    assert.deepEqual(interaction.authorizingIntegrationOwners, FROM_MEMBER);
    assert.equal(interaction.spaceId, SPACE_ID);

    const sent = await reply(interaction.token, { content: "Will do" });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.space, undefined);
    assert.equal(sent.body.channel, undefined);

    const message = await findMessage(sent.body.id);
    assert.equal(message.content, "Will do");
    assert.equal(message.authorId, botId);
    assert.deepEqual(message.authorizingIntegrationOwners, FROM_MEMBER);
  });

  test("the app can't look around in the space", async () => {
    const { message } = await postReply();
    const channel = `/channels/${OPEN_CHANNEL_ID}`;

    for (const [method, path, body] of [
      ["GET", `/spaces/${SPACE_ID}`],
      ["GET", `/spaces/${SPACE_ID}/members`],
      ["GET", channel],
      ["GET", `${channel}/messages`],
      ["POST", `${channel}/messages`, { content: "Hello" }],
      ["PATCH", `${channel}/messages/${message.id}`, { content: "Changed" }],
      ["DELETE", `${channel}/messages/${message.id}`],
    ] as const) {
      const response = await asBot(method, path, body);
      assert.ok(
        [403, 404].includes(response.status),
        `${method} ${path}: ${response.status}`,
      );
    }

    await server.request("POST", `${channel}/messages`, {
      token: ownerToken,
      body: { content: "Not for the app" },
    });
    await assert.rejects(
      bot.waitFor(isEvent("MESSAGE_CREATE"), 1000),
      /Timed out/,
    );
  });

  test("a reply can't mention roles or everyone", async () => {
    await setEveryone(EVERYONE_BITS | MentionEveryone);
    const { message } = await postReply({
      content: `@everyone <@&${SPACE_ID}> <@${USER_IDS.owner}>`,
    });
    await setEveryone(EVERYONE_BITS);

    const mentions = message.mentions.map(({ type }: { type: string }) => type);
    assert.deepEqual(mentions, ["user"]);
  });

  test("others can use the buttons while the app is installed", async () => {
    const { message } = await postReply({
      content: "Again?",
      components: [BUTTON],
    });

    const clicked = await click(message.id, ownerToken);
    assert.equal(clicked.status, 201, JSON.stringify(clicked.body));
    const interaction = await received(clicked.body.id);
    assert.equal(interaction.type, InteractionType.Component);
    assert.equal(interaction.user.id, USER_IDS.owner);
    assert.deepEqual(interaction.authorizingIntegrationOwners, FROM_MEMBER);

    const changed = await asBot(
      "PATCH",
      `/interactions/${interaction.token}/message`,
      { content: "Clicked" },
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.channel, undefined);
    assert.equal((await findMessage(message.id)).content, "Clicked");

    await setInstalled(false);
    assert.equal((await click(message.id, ownerToken)).status, 404);
  });

  test("the app opens a modal and answers what is sent", async () => {
    const { token } = await start(await registerOne());
    const opened = await asBot("POST", `/interactions/${token}/modal`, {
      customId: "details",
      title: "Details",
      fields: [
        { type: ComponentType.TextInput, customId: "when", label: "When" },
      ],
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    const { d } = await member.waitFor(isEvent("INTERACTION_MODAL_CREATE"));
    const sent = await server.request("POST", `/interactions/modals/${d.id}`, {
      token: memberToken,
      body: { values: [{ customId: "when", value: "Tomorrow" }] },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const submitted = await received(sent.body.id);
    assert.deepEqual(submitted.authorizingIntegrationOwners, FROM_MEMBER);
    assert.equal(
      (await reply(submitted.token, { content: "Saved" })).status,
      201,
    );
  });

  test("replies stay private without the permission", async () => {
    for (const missing of [UseExternalApps, SendMessages]) {
      await setEveryone(EVERYONE_BITS & ~missing);
      assert.deepEqual((await list()).names, ["remind"]);

      const { message } = await postReply({
        content: "Only for you",
        components: [BUTTON],
      });
      assert.equal(String(message.flags), EPHEMERAL);
      assert.equal(await findMessage(message.id), undefined);
      assert.equal((await click(message.id, ownerToken)).status, 404);
      assert.equal((await click(message.id, memberToken)).status, 201);
    }

    await setEveryone(EVERYONE_BITS & ~UseApplicationCommands);
    assert.equal((await list()).status, 403);
    await setEveryone(EVERYONE_BITS);
  });

  test("the app edits and deletes its public replies with the token", async () => {
    const { token, message } = await postReply();
    const path = `/interactions/${token}/replies/${message.id}`;

    const edited = await asBot("PATCH", path, { content: "Changed" });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.channel, undefined);
    assert.equal((await findMessage(message.id)).content, "Changed");

    const { token: laterToken } = await start(await registerOne());
    const own = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      { token: ownerToken, body: { content: "Owner's message" } },
    );
    for (const [usedToken, messageId] of [
      [laterToken, message.id],
      [token, own.body.id],
    ]) {
      const wrongPath = `/interactions/${usedToken}/replies/${messageId}`;
      const changed = await asBot("PATCH", wrongPath, { content: "Mine now" });
      assert.equal(changed.status, 404);
      assert.equal((await asBot("DELETE", wrongPath)).status, 404);
    }

    await setEveryone(EVERYONE_BITS & ~UseExternalApps);
    const refused = await asBot("PATCH", path, { content: "Not allowed" });
    await setEveryone(EVERYONE_BITS);
    assert.equal(refused.status, 403);
    assert.equal((await findMessage(message.id)).content, "Changed");

    assert.equal((await asBot("DELETE", path)).status, 204);
    assert.equal(await findMessage(message.id), undefined);
    assert.equal((await asBot("DELETE", path)).status, 404);
  });

  test("the app deletes a private reply", async () => {
    const { token, message } = await postReply({
      content: "Only for you",
      flags: EPHEMERAL,
    });
    const path = `/interactions/${token}/replies/${message.id}`;

    assert.equal((await asBot("DELETE", path)).status, 204);
    await member.waitFor(
      (event: GatewayMessage) =>
        isEvent("MESSAGE_DELETE")(event) && event.d.id === message.id,
    );
    const edited = await asBot("PATCH", path, { content: "Again" });
    assert.equal(edited.status, 404);
  });

  test("the app sends up to 5 more replies after the first", async () => {
    const { token } = await start(await registerOne());
    const deferred = await reply(token, { deferred: true });
    assert.equal(deferred.status, 200, JSON.stringify(deferred.body));

    const sent = await Promise.all(
      Array.from({ length: 8 }, (_reply, index) =>
        reply(token, {
          content: `Reply ${index}`,
          flags: index % 2 === 0 ? EPHEMERAL : "0",
        }),
      ),
    );
    const statuses = sent.map(({ status }) => status).sort();
    assert.deepEqual(statuses, [201, 201, 201, 201, 201, 201, 400, 400]);
    assert.equal((await reply(token, { content: "Late" })).status, 400);
  });

  test("changing the message counts as the first answer", async () => {
    const { message } = await postReply({
      content: "Again?",
      components: [BUTTON],
    });
    const clicked = await click(message.id, memberToken);
    const { token } = await received(clicked.body.id);
    const changed = await asBot("PATCH", `/interactions/${token}/message`, {
      content: "Clicked",
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    for (let i = 0; i < 5; i++)
      assert.equal((await reply(token, { content: `More ${i}` })).status, 201);
    assert.equal((await reply(token, { content: "Late" })).status, 400);
  });

  test("removing the app stops its answers", async () => {
    const commandId = await registerOne();
    const { token } = await start(commandId);

    await setInstalled(false);
    assert.equal((await reply(token, { content: "Late" })).status, 404);
    assert.deepEqual((await list()).names, []);
    assert.equal((await run(commandId)).status, 404);
  });

  test("a space can keep an app out with a ban", async () => {
    const commandId = await registerOne();
    const { token } = await start(commandId);
    const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
      token: ownerToken,
      body: { applicationId: botId, permissions: "0" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const banned = await server.request(
      "PUT",
      `/spaces/${SPACE_ID}/members/${botId}/ban`,
      {
        token: ownerToken,
        body: { reason: "Not wanted", deleteMessageTimeframe: 0 },
      },
    );
    assert.equal(banned.status, 200, JSON.stringify(banned.body));

    assert.deepEqual((await list()).names, []);
    assert.equal((await run(commandId)).status, 404);
    assert.equal((await reply(token, { content: "Banned" })).status, 404);

    await server.pool.query(`delete from space_bans where "userId" = $1`, [
      botId,
    ]);
    assert.deepEqual((await list()).names, ["remind"]);
  });

  test("the person who ran a command can delete the reply", async () => {
    const remove = (messageId: string, token: string) =>
      server.request(
        "DELETE",
        `/channels/${OPEN_CHANNEL_ID}/messages/${messageId}`,
        { token },
      );
    const own = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      { token: ownerToken, body: { content: "Owner's message" } },
    );
    assert.equal((await remove(own.body.id, memberToken)).status, 403);

    const { message } = await postReply();
    assert.equal((await remove(message.id, memberToken)).status, 200);
    assert.equal(await findMessage(message.id), undefined);
  });

  test("a command says where it can be added and used", async () => {
    const saved = await register([
      { name: "everywhere", description: "Any" },
      {
        name: "spaces",
        description: "Spaces only",
        integrationTypes: [SpaceInstall],
      },
      {
        name: "personal",
        description: "User installs only",
        integrationTypes: [UserInstall, UserInstall],
        contexts: [InteractionContextType.Space],
      },
      {
        name: "private",
        description: "Not in spaces",
        contexts: [InteractionContextType.PrivateChannel],
      },
      {
        name: "moderate",
        description: "Needs a permission",
        defaultPermissions: ManageMessages.toString(),
      },
    ]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const [personal, everywhere] = ["personal", "everywhere"].map((name) =>
      saved.body.find((command: { name: string }) => command.name === name),
    );
    assert.deepEqual(personal.integrationTypes, [UserInstall]);
    assert.equal(everywhere.integrationTypes, null);
    assert.equal(everywhere.contexts, null);
    assert.deepEqual((await list()).names, ["everywhere", "personal"]);

    for (const limits of [
      { integrationTypes: [] },
      { integrationTypes: [7] },
      { contexts: [] },
      { contexts: [1] },
    ])
      assert.equal(
        (await register([{ name: "bad", description: "Bad", ...limits }]))
          .status,
        400,
        JSON.stringify(limits),
      );

    await updateBot({ integrationTypes: [SpaceInstall] });
    assert.deepEqual((await list()).names, []);
    assert.equal(
      (
        await register([
          {
            name: "personal",
            description: "Off",
            integrationTypes: [UserInstall],
          },
        ])
      ).status,
      400,
    );
    await updateBot({ integrationTypes: [SpaceInstall, UserInstall] });
  });

  test("in a space that has the app, the space decides", async () => {
    const commandId = await registerOne();
    const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
      token: ownerToken,
      body: { applicationId: botId, permissions: "0" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));

    assert.deepEqual((await list()).names, ["remind"]);
    const interaction = await start(commandId);
    assert.deepEqual(interaction.authorizingIntegrationOwners, {
      [SpaceInstall]: SPACE_ID,
      [UserInstall]: USER_IDS.member,
    });
    const sent = await reply(interaction.token, { content: "From the space" });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal(
      (await findMessage(sent.body.id)).authorizingIntegrationOwners,
      null,
    );

    const denied = await server.request(
      "PUT",
      `/spaces/${SPACE_ID}/bots/${botId}/permissions`,
      {
        token: ownerToken,
        body: {
          permissions: [{ targetId: USER_IDS.member, type: 1, allow: false }],
        },
      },
    );
    assert.equal(denied.status, 200, JSON.stringify(denied.body));
    assert.deepEqual((await list()).names, []);
    assert.equal((await run(commandId)).status, 404);

    const inSpace = await asBot(
      "PUT",
      `/applications/${botId}/spaces/${SPACE_ID}/commands`,
      [{ name: "here", description: "Here", contexts: [0] }],
    );
    assert.equal(inSpace.status, 400);
  });
});
