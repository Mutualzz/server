import { ApplicationCommandType, InteractionType } from "@mutualzz/types";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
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

let server: TestServer;
let ownerToken: string;
let botId: string;
let botHeaders: Record<string, string>;
let bot: GatewayConnection;
const openConnections: GatewayConnection[] = [];

const register = (commands: object[]) =>
  server.request("PUT", `/applications/${botId}/commands`, {
    headers: botHeaders,
    body: commands,
  });

const run = (body: object) =>
  server.request("POST", `/channels/${OPEN_CHANNEL_ID}/interactions`, {
    token: ownerToken,
    body,
  });

const received = async (id: string) =>
  (
    await bot.waitFor(
      (message: GatewayMessage) =>
        isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
    )
  ).d;

const send = async (channelId: string, body: object) => {
  const sent = await server.request("POST", `/channels/${channelId}/messages`, {
    token: ownerToken,
    body,
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return sent.body.id as string;
};

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  ownerToken = (await server.login("owner")).body.token;

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Helper" },
  });
  botId = application.body.id;
  const created = await server.request("POST", `/applications/${botId}/bot`, {
    token: ownerToken,
  });
  botHeaders = { authorization: `Bot ${created.body.token}` };
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.ok(added.status < 300, JSON.stringify(added.body));

  bot = (await identify(server.gatewayUrl, `Bot ${created.body.token}`))
    .connection;
  openConnections.push(bot);
});

after(async () => {
  await Promise.all(openConnections.map((connection) => connection.close()));
  await server?.stop();
});

describe("user and message commands", () => {
  test("a bot registers commands of every type", async () => {
    const menuCommands = (type: ApplicationCommandType, count: number) =>
      Array.from({ length: count }, (_, i) => ({ type, name: `Item ${i}` }));

    for (const commands of [
      menuCommands(ApplicationCommandType.User, 6),
      menuCommands(ApplicationCommandType.Message, 6),
      [
        { type: 1, name: "Info" },
        { type: 1, name: "Info" },
      ],
      [{ type: 1, name: "Two\nlines" }],
      [{ type: 1, name: "a".repeat(33) }],
      [{ type: 0, name: "Has Capitals", description: "Not allowed" }],
      [{ type: 3, name: "Unknown" }],
    ])
      assert.equal((await register(commands)).status, 400);

    const saved = await register([
      { name: "info", description: "About someone" },
      { type: 1, name: "info" },
      { type: 2, name: "info" },
    ]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(
      saved.body.map((command: { type: number }) => command.type).sort(),
      [0, 1, 2],
    );

    const changed = await register([{ type: 2, name: "info" }]);
    assert.equal(changed.body.length, 1);
    assert.equal(
      changed.body[0].id,
      saved.body.find((command: { type: number }) => command.type === 2).id,
    );

    const listed = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/commands`,
      { token: ownerToken },
    );
    assert.deepEqual(
      listed.body.commands.map((command: { type: number }) => command.type),
      [2],
    );
  });

  test("the bot gets the person or message a command is used on", async () => {
    const saved = await register([
      { type: 1, name: "User Info" },
      { type: 2, name: "Quote Message" },
    ]);
    const [userCommandId, messageCommandId] = [1, 2].map(
      (type) =>
        saved.body.find((command: { type: number }) => command.type === type)
          .id,
    );

    const firstId = await send(OPEN_CHANNEL_ID, { content: "Hidden first" });
    const messageId = await send(OPEN_CHANNEL_ID, {
      content: "Quote me",
      repliedToId: firstId,
    });
    const hiddenId = await send(HIDDEN_CHANNEL_ID, { content: "Secret" });
    const { d: seen } = await bot.waitFor(
      (message) =>
        isEvent("MESSAGE_CREATE")(message) && message.d.id === messageId,
    );
    assert.equal(seen.content, "");

    for (const body of [
      { commandId: userCommandId },
      { commandId: userCommandId, targetId: "999" },
      { commandId: messageCommandId, targetId: USER_IDS.member },
      { commandId: messageCommandId, targetId: hiddenId },
    ])
      assert.equal((await run(body)).status, 400);

    const onUser = await run({
      commandId: userCommandId,
      targetId: USER_IDS.member,
    });
    assert.equal(onUser.status, 201, JSON.stringify(onUser.body));
    const userInteraction = await received(onUser.body.id);
    assert.equal(userInteraction.type, InteractionType.Command);
    assert.equal(userInteraction.command.type, ApplicationCommandType.User);
    assert.equal(userInteraction.command.name, "User Info");
    assert.equal(userInteraction.command.targetUser.id, USER_IDS.member);
    assert.equal(userInteraction.command.targetUser.email, undefined);
    assert.equal(userInteraction.command.options, undefined);

    const onMessage = await run({
      commandId: messageCommandId,
      targetId: messageId,
    });
    assert.equal(onMessage.status, 201, JSON.stringify(onMessage.body));
    const { command, token } = await received(onMessage.body.id);
    assert.equal(command.type, ApplicationCommandType.Message);
    assert.equal(command.targetMessage.id, messageId);
    assert.equal(command.targetMessage.content, "Quote me");
    assert.equal(command.targetMessage.author.id, USER_IDS.owner);
    assert.equal(command.targetMessage.author.email, undefined);
    assert.equal(command.targetMessage.repliedTo.content, "");

    const reply = await server.request(
      "POST",
      `/interactions/${token}/replies`,
      { headers: botHeaders, body: { content: "Quoted" } },
    );
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    assert.equal(reply.body.interaction.commandName, "Quote Message");
    assert.equal(
      reply.body.interaction.commandType,
      ApplicationCommandType.Message,
    );
  });
});
