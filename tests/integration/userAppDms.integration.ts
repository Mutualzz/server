import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ApplicationIntegrationType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  InteractionContextType,
  RelationshipType,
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
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const { SpaceInstall, UserInstall } = ApplicationIntegrationType;
const { Space, PrivateChannel } = InteractionContextType;

const DM_CHANNEL_ID = "2501";
const GROUP_CHANNEL_ID = "2502";
const PUBLIC = "0";
const EPHEMERAL = "1";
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
let botId: string;
let botHeaders: Record<string, string>;
let bot: GatewayConnection;
let friend: GatewayConnection;
let ownerToken: string;
let memberToken: string;
let friendToken: string;
let commandIds: Record<string, string>;

const asBot = (method: string, path: string, body?: object) =>
  server.request(method, path, { headers: botHeaders, body });

const setInstalled = (isInstalled: boolean) =>
  server.pool.query(
    isInstalled
      ? `insert into application_user_installs ("userId", "applicationId")
         values ($1, $2) on conflict do nothing`
      : `delete from application_user_installs
         where "userId" = $1 and "applicationId" = $2`,
    [USER_IDS.member, botId],
  );

const block = (userId: string, blockedId: string) =>
  server.pool.query(
    `insert into relationships (id, "userId", "otherUserId", type)
     values (1, $1, $2, $3)`,
    [userId, blockedId, RelationshipType.Blocked],
  );

const list = async (token = memberToken, channelId = DM_CHANNEL_ID) => {
  const { status, body } = await server.request(
    "GET",
    `/channels/${channelId}/commands`,
    { token },
  );
  return {
    status,
    names: body.commands?.map((command: { name: string }) => command.name),
  };
};

const run = (
  name: string,
  body: object = {},
  { token = memberToken, channelId = DM_CHANNEL_ID } = {},
) =>
  server.request("POST", `/channels/${channelId}/interactions`, {
    token,
    body: { commandId: commandIds[name], ...body },
  });

const received = async (id: string) =>
  (
    await bot.waitFor(
      (message: GatewayMessage) =>
        isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
    )
  ).d;

const start = async (name: string, body?: object, channelId?: string) => {
  const started = await run(name, body, { channelId });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return received(started.body.id);
};

const reply = (token: string, body: object = { content: "Done" }) =>
  asBot("POST", `/interactions/${token}/replies`, body);

const postReply = async (body?: object, channelId?: string) => {
  const { token } = await start("remind", undefined, channelId);
  const sent = await reply(token, body);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return { token, message: sent.body };
};

const click = (messageId: string, token: string) =>
  server.request(
    "POST",
    `/channels/${DM_CHANNEL_ID}/messages/${messageId}/interactions`,
    { token, body: { customId: "again" } },
  );

const say = async (body: object, token = friendToken) => {
  const sent = await server.request(
    "POST",
    `/channels/${DM_CHANNEL_ID}/messages`,
    { token, body },
  );
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return sent.body;
};

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  redis = new Redis({ host: "127.0.0.1", port: Number(server.redisPort) });
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;
  friendToken = (await server.login("outsider")).body.token;

  await server.pool.query(
    `insert into channels (id, type) values ($1, $2), ($3, $4)`,
    [DM_CHANNEL_ID, ChannelType.DM, GROUP_CHANNEL_ID, ChannelType.GroupDM],
  );
  await server.pool.query(
    `insert into channel_recipients ("channelId", "userId")
     values ($1, $3), ($1, $4), ($2, $3), ($2, $4), ($2, $5)`,
    [
      DM_CHANNEL_ID,
      GROUP_CHANNEL_ID,
      USER_IDS.member,
      USER_IDS.outsider,
      USER_IDS.leaver,
    ],
  );

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Helper" },
  });
  botId = application.body.id;
  const created = await server.request("POST", `/applications/${botId}/bot`, {
    token: ownerToken,
  });
  botHeaders = { authorization: `Bot ${created.body.token}` };
  const updated = await server.request("PATCH", `/applications/${botId}/bot`, {
    token: ownerToken,
    body: { integrationTypes: [SpaceInstall, UserInstall] },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));

  const saved = await asBot("PUT", `/applications/${botId}/commands`, [
    { name: "remind", description: "Reminds you" },
    {
      name: "greet",
      description: "Greets someone",
      options: [
        {
          name: "who",
          description: "Who to greet",
          type: ApplicationCommandOptionType.User,
        },
        {
          name: "role",
          description: "A role",
          type: ApplicationCommandOptionType.Role,
        },
        {
          name: "channel",
          description: "A channel",
          type: ApplicationCommandOptionType.Channel,
        },
      ],
    },
    { name: "spaceonly", description: "In spaces", contexts: [Space] },
    { name: "dmonly", description: "In DMs", contexts: [PrivateChannel] },
    { name: "adults", description: "For adults", nsfw: true },
    {
      name: "installed",
      description: "For spaces with the app",
      integrationTypes: [SpaceInstall],
    },
    { type: ApplicationCommandType.User, name: "User Info" },
    { type: ApplicationCommandType.Message, name: "Quote" },
  ]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  commandIds = Object.fromEntries(
    saved.body.map(({ id, name }: { id: string; name: string }) => [name, id]),
  );

  bot = (await identify(server.gatewayUrl, `Bot ${created.body.token}`))
    .connection;
  friend = (await identify(server.gatewayUrl, friendToken)).connection;
});

beforeEach(async () => {
  const limits = await redis.keys("rl:*");
  if (limits.length > 0) await redis.del(...limits);
  await server.pool.query("delete from relationships");
  await server.pool.query("delete from user_settings");
  await setInstalled(true);
});

after(async () => {
  await bot?.close();
  await friend?.close();
  redis?.disconnect();
  await server?.stop();
});

describe("user-installed apps in DMs", () => {
  test("only the person with the app sees the commands that work there", async () => {
    assert.deepEqual(await list(), {
      status: 200,
      names: ["dmonly", "greet", "Quote", "remind", "User Info"],
    });
    assert.deepEqual((await list(memberToken, GROUP_CHANNEL_ID)).names, [
      "dmonly",
      "greet",
      "Quote",
      "remind",
      "User Info",
    ]);
    assert.deepEqual((await list(friendToken)).names, []);
    assert.equal((await list(ownerToken)).status, 403);
    assert.equal((await run("spaceonly")).status, 404);
    assert.equal((await run("remind", {}, { token: friendToken })).status, 404);
    assert.equal((await run("remind", {}, { token: ownerToken })).status, 403);
  });

  for (const channelId of [DM_CHANNEL_ID, GROUP_CHANNEL_ID])
    test(`everyone in ${channelId} sees the reply`, async () => {
      const interaction = await start("remind", undefined, channelId);
      assert.equal(interaction.spaceId, null);
      assert.equal(interaction.channelId, channelId);
      assert.equal(interaction.context, PrivateChannel);
      assert.deepEqual(interaction.authorizingIntegrationOwners, {
        [UserInstall]: USER_IDS.member,
      });

      const sent = await reply(interaction.token);
      assert.equal(sent.status, 201, JSON.stringify(sent.body));
      assert.equal(sent.body.channel, undefined);

      const { d: seen } = await friend.waitFor(
        (message: GatewayMessage) =>
          isEvent("MESSAGE_CREATE")(message) && message.d.id === sent.body.id,
      );
      assert.equal(seen.authorId, botId);
      assert.equal(seen.interaction.userId, USER_IDS.member);
    });

  test("the app can't reach the DM on its own", async () => {
    const { message } = await postReply();
    const channelPath = `/channels/${DM_CHANNEL_ID}`;
    const messagePath = `${channelPath}/messages/${message.id}`;

    const attempts = await Promise.all([
      asBot("GET", channelPath),
      asBot("GET", `${channelPath}/messages`),
      asBot("GET", `${channelPath}/messages/pins`),
      asBot("POST", `${channelPath}/messages`, { content: "Hi" }),
      asBot("PATCH", messagePath, { content: "Changed" }),
      asBot("DELETE", messagePath),
      asBot("PUT", `${messagePath}/reactions/@me`, {
        emoji: { type: "unicode", value: "👍" },
      }),
    ]);
    assert.deepEqual(
      attempts.map(({ status }) => status),
      attempts.map(() => 403),
    );

    await say({ content: "Between us" });
    await start("remind");
    assert.equal(bot.unread.some(isEvent("MESSAGE_CREATE")), false);
  });

  test("the app edits and deletes its replies with the token", async () => {
    const { token, message } = await postReply();
    const path = `/interactions/${token}/replies/${message.id}`;

    const edited = await asBot("PATCH", path, { content: "Changed" });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.content, "Changed");
    assert.equal((await asBot("DELETE", path)).status, 204);
  });

  test("the person who ran the command can delete the reply", async () => {
    const { message } = await postReply();
    const remove = (token: string) =>
      server.request(
        "DELETE",
        `/channels/${DM_CHANNEL_ID}/messages/${message.id}`,
        { token },
      );

    assert.equal((await remove(ownerToken)).status, 403);
    assert.equal((await remove(friendToken)).status, 403);
    assert.ok((await remove(memberToken)).status < 300);
  });

  test("everyone in the DM can use the buttons while the app is installed", async () => {
    const { message } = await postReply({
      content: "Pick",
      components: [BUTTON],
    });
    assert.equal((await click(message.id, ownerToken)).status, 403);

    const clicked = await click(message.id, friendToken);
    assert.equal(clicked.status, 201, JSON.stringify(clicked.body));
    const interaction = await received(clicked.body.id);
    assert.equal(interaction.spaceId, null);
    assert.equal(interaction.context, PrivateChannel);
    assert.equal(interaction.user.id, USER_IDS.outsider);

    const updated = await asBot(
      "PATCH",
      `/interactions/${interaction.token}/message`,
      { content: "Picked" },
    );
    assert.equal(updated.status, 200, JSON.stringify(updated.body));

    await setInstalled(false);
    assert.equal((await click(message.id, friendToken)).status, 404);
  });

  test("a modal opens and is sent back", async () => {
    const { id, token } = await start("remind");
    const opened = await asBot("POST", `/interactions/${token}/modal`, {
      title: "When?",
      customId: "when",
      fields: [
        { type: ComponentType.TextInput, customId: "time", label: "Time" },
      ],
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    const submitted = await server.request(
      "POST",
      `/interactions/modals/${id}`,
      {
        token: memberToken,
        body: { values: [{ customId: "time", value: "Noon" }] },
      },
    );
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const interaction = await received(submitted.body.id);
    assert.equal(interaction.spaceId, null);
    assert.equal((await reply(interaction.token)).status, 201);
  });

  test("options and user commands only take people in the DM", async () => {
    const greet = (name: string, value: string) =>
      run("greet", { options: [{ name, value }] });

    assert.equal((await greet("who", USER_IDS.outsider)).status, 201);
    assert.equal((await greet("who", USER_IDS.owner)).status, 400);
    assert.equal((await greet("role", "1001")).status, 400);
    assert.equal((await greet("channel", DM_CHANNEL_ID)).status, 400);

    const { command } = await start("User Info", {
      targetId: USER_IDS.outsider,
    });
    assert.equal(command.targetUser.id, USER_IDS.outsider);
    assert.equal(
      (await run("User Info", { targetId: USER_IDS.owner })).status,
      400,
    );
  });

  test("a message command only gives the app that one message", async () => {
    const secret = await say({ content: "A secret" });
    const answer = await say({ content: "Quote me", repliedToId: secret.id });

    const interaction = await start("Quote", { targetId: answer.id });
    const { targetMessage } = interaction.command;
    assert.equal(targetMessage.content, "Quote me");
    assert.equal(JSON.stringify(interaction).includes("A secret"), false);
    assert.equal(targetMessage.channel, undefined);
  });

  test("a block between the people stops commands", async () => {
    const { token, message } = await postReply({
      content: "Pick",
      components: [BUTTON],
    });

    await block(USER_IDS.outsider, USER_IDS.member);
    assert.deepEqual((await list()).names, []);
    assert.equal((await run("remind")).status, 404);

    const late = await reply(token);
    assert.equal(late.body.flags?.toString(), EPHEMERAL);
    const edited = await asBot(
      "PATCH",
      `/interactions/${token}/replies/${message.id}`,
      { content: "Changed" },
    );
    assert.equal(edited.status, 403);
  });

  test("someone who only takes DMs from friends gets no commands", async () => {
    await server.pool.query(
      `insert into user_settings ("userId", "whoCanDm") values ($1, 'friends')`,
      [USER_IDS.outsider],
    );
    assert.deepEqual((await list()).names, []);
    assert.equal((await run("remind")).status, 404);
  });

  test("replies stay private when someone there blocked the app", async () => {
    assert.equal((await postReply()).message.flags?.toString(), PUBLIC);

    await block(USER_IDS.outsider, botId);
    for (const channelId of [DM_CHANNEL_ID, GROUP_CHANNEL_ID]) {
      const { message } = await postReply(undefined, channelId);
      assert.equal(message.flags?.toString(), EPHEMERAL);
      assert.equal(message.spaceId, null);
    }
  });

  test("removing the app stops its answers", async () => {
    const { token } = await start("remind");
    await setInstalled(false);

    assert.equal((await reply(token)).status, 404);
    assert.deepEqual((await list()).names, []);
  });
});
