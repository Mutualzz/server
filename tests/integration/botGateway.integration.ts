import {
  ComponentType,
  GatewayCloseCodes,
  GatewayOpcodes,
  InteractionType,
} from "@mutualzz/types";
import * as erlpack from "harmony-erlpack";
import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { deflateSync, inflateSync } from "node:zlib";
import { WebSocket } from "ws";
import {
  connectGateway,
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
import { messageFlags } from "@mutualzz/bitfield";

let server: TestServer;
let ownerToken: string;
let memberToken: string;
let botId: string;
let botToken: string;
let bot: GatewayConnection;
let sessionId: string;
const openConnections: GatewayConnection[] = [];

const messagesPath = `/channels/${OPEN_CHANNEL_ID}/messages`;

const connectBot = async () => {
  const login = await identify(server.gatewayUrl, `Bot ${botToken}`);
  openConnections.push(login.connection);
  return login;
};

const sendMessage = async (content: string) => {
  const sent = await server.request("POST", messagesPath, {
    token: memberToken,
    body: { content },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return sent.body.id as string;
};

const isMessage = (id: string) => (message: GatewayMessage) =>
  isEvent("MESSAGE_CREATE")(message) && message.d.id === id;

const setFlags = async (flags: string) => {
  const updated = await server.request("PATCH", `/applications/${botId}/bot`, {
    token: ownerToken,
    body: { flags },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
};

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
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
  botToken = created.body.token;
});

after(async () => {
  await Promise.all(openConnections.map((connection) => connection.close()));
  await server?.stop();
});

describe("bots on the gateway", () => {
  test("a wrong or unprefixed token is refused", async () => {
    for (const token of ["Bot wrong", botToken]) {
      const connection = await connectGateway(server.gatewayUrl);
      connection.send(GatewayOpcodes.Identify, { token });
      const { code } = await connection.closed;
      assert.equal(code, GatewayCloseCodes.AuthenticationFailed);
    }
  });

  for (const encoding of ["json", "etf"])
    for (const compress of ["none", "zlib-stream"])
      for (const compressesSent of compress === "none"
        ? [false]
        : [true, false])
        test(`a bot logs in with ${encoding}, ${compress}${compressesSent ? " both ways" : ""}`, async () => {
          const { origin } = new URL(server.gatewayUrl);
          const socket = new WebSocket(
            `${origin}/?encoding=${encoding}&compress=${compress}`,
            { headers: { "user-agent": "mutualzz-integration-test" } },
          );
          const read = async () => {
            const [data] = (await once(socket, "message", {
              signal: AbortSignal.timeout(5_000),
            })) as [Buffer];
            const bytes = compress === "none" ? data : inflateSync(data);
            return encoding === "etf"
              ? erlpack.unpack(Uint8Array.from(bytes).buffer)
              : JSON.parse(bytes.toString());
          };

          try {
            assert.equal((await read()).op, GatewayOpcodes.Hello);
            const login = {
              op: GatewayOpcodes.Identify,
              d: { token: `Bot ${botToken}` },
            };
            const packed = Buffer.from(
              encoding === "etf"
                ? new Uint8Array(erlpack.pack(login))
                : JSON.stringify(login),
            );
            const ready = read();
            socket.send(compressesSent ? deflateSync(packed) : packed);
            assert.equal((await ready).t, "READY");
          } finally {
            socket.terminate();
          }
        });

  test("a bot gets a small ready message", async () => {
    const login = await connectBot();
    bot = login.connection;
    sessionId = login.ready.d.sessionId;

    assert.deepEqual(Object.keys(login.ready.d).sort(), [
      "applicationId",
      "sessionId",
      "spaces",
      "user",
    ]);
    assert.equal(login.ready.d.applicationId, botId);
    assert.deepEqual(login.ready.d.spaces, []);
    assert.equal(login.ready.d.user.hash, undefined);
  });

  test("a connected bot learns about a space it is added to", async () => {
    const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
      token: ownerToken,
      body: { applicationId: botId, permissions: "0" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.body));

    const created = await bot.waitFor(isEvent("SPACE_CREATE"));
    assert.equal(created.d.id, SPACE_ID);
    assert.equal(created.d.members[0].userId, botId);
    assert.ok(
      created.d.channels.some(
        (channel: { id: string }) => channel.id === OPEN_CHANNEL_ID,
      ),
    );
  });

  test("message content follows the switch without reconnecting", async () => {
    const hidden = await bot.waitFor(isMessage(await sendMessage("a secret")));
    assert.equal(hidden.d.content, "");

    const mention = `hi <@${botId}>`;
    const mentioned = await bot.waitFor(isMessage(await sendMessage(mention)));
    assert.equal(mentioned.d.content, mention);

    await setFlags("2");
    const update = await bot.waitFor(isEvent("APPLICATION_BOT_UPDATE"));
    assert.equal(update.d.flags, "2");
    const shown = await bot.waitFor(isMessage(await sendMessage("readable")));
    assert.equal(shown.d.content, "readable");

    await setFlags("0");
    await bot.waitFor(isEvent("APPLICATION_BOT_UPDATE"));
    const hiddenAgain = await bot.waitFor(
      isMessage(await sendMessage("another secret")),
    );
    assert.equal(hiddenAgain.d.content, "");
  });

  test("a bot gets no typing or presence, and members have none", async () => {
    const member = await identify(server.gatewayUrl, memberToken);
    openConnections.push(member.connection);
    member.connection.send(GatewayOpcodes.TypingStart, {
      channelId: OPEN_CHANNEL_ID,
    });
    await member.connection.waitFor(isEvent("TYPING_START"));

    bot.send(GatewayOpcodes.PresenceUpdate, {
      status: "online",
      activities: [],
      device: "web",
    });
    bot.send(GatewayOpcodes.RequestSpaceMembers, {
      nonce: "members",
      spaceId: SPACE_ID,
      userIds: [USER_IDS.member],
    });
    const chunk = await bot.waitFor(isEvent("SPACE_MEMBERS_CHUNK"));
    assert.equal(chunk.d.members.length, 1);
    assert.equal(chunk.d.members[0].presence, undefined);
    assert.deepEqual(
      Object.keys(chunk.d.members[0].user).filter((field) =>
        /^(age|hash|email|dateOfBirth|discordId|lastSeenAt|restrict|deletion|previousAvatars)/.test(
          field,
        ),
      ),
      [],
    );

    await bot.waitFor(isMessage(await sendMessage("after typing")));
    const events = bot.unread.map((message) => message.t);
    assert.ok(!events.includes("TYPING_START"));
    assert.ok(!events.includes("PRESENCE_UPDATE"));
  });

  test("a bot resumes and keeps its limits", async () => {
    const seq = bot.lastSequence();
    await bot.close();
    const missedId = await sendMessage("missed secret");

    bot = await connectGateway(server.gatewayUrl);
    openConnections.push(bot);
    bot.send(GatewayOpcodes.Resume, {
      token: `Bot ${botToken}`,
      sessionId,
      seq,
    });
    const missed = await bot.waitFor(isMessage(missedId));
    assert.equal(missed.d.content, "");
    const resumed = await bot.waitFor(isEvent("RESUME"));
    assert.equal(resumed.d.voiceStates, undefined);

    const live = await bot.waitFor(isMessage(await sendMessage("live")));
    assert.equal(live.d.content, "");
  });

  test("a bot gets the commands people run", async () => {
    const saved = await server.request(
      "PUT",
      `/applications/${botId}/commands`,
      {
        headers: { authorization: `Bot ${botToken}` },
        body: [
          {
            name: "clean",
            description: "Clean up after someone",
            options: [
              { name: "who", description: "Who", type: 4, required: true },
              { name: "count", description: "How many", type: 1, maxValue: 50 },
            ],
          },
        ],
      },
    );
    const commandId = saved.body[0].id;

    const run = (
      options: { name: string; value: unknown }[],
      token = ownerToken,
    ) =>
      server.request("POST", `/channels/${OPEN_CHANNEL_ID}/interactions`, {
        token,
        body: { commandId, options },
      });
    const who = { name: "who", value: USER_IDS.member };

    assert.equal((await run([who], memberToken)).status, 403);
    for (const [options, message] of [
      [[], "who is required"],
      [[{ name: "who", value: "999" }], "who must be a member of this space"],
      [[who, { name: "count", value: 51 }], "count must be at most 50"],
      [[who, { name: "count", value: 1.5 }], "count must be a whole number"],
      [[who, { name: "why", value: "x" }], "why isn't an option"],
    ] as const) {
      const refused = await run([...options]);
      assert.equal(refused.status, 400, message);
      assert.match(JSON.stringify(refused.body), new RegExp(message));
    }

    const ran = await run([who, { name: "count", value: 5 }]);
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
    assert.deepEqual(Object.keys(ran.body), ["id"]);

    const { d: interaction } = await bot.waitFor(isEvent("INTERACTION_CREATE"));
    assert.equal(interaction.id, ran.body.id);
    assert.equal(interaction.user.id, USER_IDS.owner);
    assert.equal(interaction.user.email, undefined);
    assert.ok(interaction.token);
    assert.deepEqual(interaction.command, {
      id: commandId,
      type: 0,
      name: "clean",
      options: [
        { name: "who", type: 4, value: USER_IDS.member },
        { name: "count", type: 1, value: 5 },
      ],
    });
  });

  test("commands follow slowmode", async () => {
    const setSlowmode = async (seconds: number) => {
      const updated = await server.request(
        "PATCH",
        `/channels/${OPEN_CHANNEL_ID}`,
        { token: ownerToken, body: { rateLimitPerUser: seconds } },
      );
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
    };
    const { rows } = await server.pool.query(
      `select allow from roles where id = $1`,
      [SPACE_ID],
    );
    await server.request("PATCH", `/spaces/${SPACE_ID}/roles/${SPACE_ID}`, {
      token: ownerToken,
      body: { allow: String(BigInt(rows[0].allow) | (1n << 47n)) },
    });
    const listed = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/commands`,
      { token: memberToken },
    );
    const run = () =>
      server.request("POST", `/channels/${OPEN_CHANNEL_ID}/interactions`, {
        token: memberToken,
        body: {
          commandId: listed.body.commands[0].id,
          options: [{ name: "who", value: USER_IDS.owner }],
        },
      });

    await setSlowmode(60);
    assert.equal((await run()).status, 201);
    assert.equal((await run()).status, 429);
    await setSlowmode(0);
  });

  test("a bot answers the commands people run", async () => {
    const owner = await identify(server.gatewayUrl, ownerToken);
    const member = await identify(server.gatewayUrl, memberToken);
    openConnections.push(owner.connection, member.connection);

    const listed = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/commands`,
      { token: ownerToken },
    );
    const run = async () => {
      const ran = await server.request(
        "POST",
        `/channels/${OPEN_CHANNEL_ID}/interactions`,
        {
          token: ownerToken,
          body: {
            commandId: listed.body.commands[0].id,
            options: [{ name: "who", value: USER_IDS.member }],
          },
        },
      );
      const { d: interaction } = await bot.waitFor(
        (message) =>
          isEvent("INTERACTION_CREATE")(message) &&
          message.d.id === ran.body.id,
      );
      return interaction as { id: string; token: string };
    };
    const answer = (
      token: string,
      body: object,
      headers: Record<string, string> = { authorization: `Bot ${botToken}` },
    ) =>
      server.request("POST", `/interactions/${token}/replies`, {
        headers,
        body,
      });

    const first = await run();
    const stolen = await answer(
      first.token,
      { content: "not the bot" },
      { authorization: `Bearer ${memberToken}` },
    );
    assert.equal(stolen.status, 404);

    const reply = await answer(first.token, {
      content: "All clean",
      flags: messageFlags.System.toString(),
    });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    assert.equal(reply.body.flags, "0");
    const seen = await member.connection.waitFor(isMessage(reply.body.id));
    assert.deepEqual(seen.d.interaction, {
      id: first.id,
      userId: USER_IDS.owner,
      commandName: "clean",
    });
    const history = await server.request("GET", messagesPath, {
      token: memberToken,
    });
    assert.equal(
      history.body.find(
        (message: { id: string }) => message.id === reply.body.id,
      ).interaction.commandName,
      "clean",
    );

    const secret = await answer(first.token, {
      content: "Only for you",
      flags: messageFlags.Ephemeral.toString(),
    });
    assert.equal(secret.status, 201, JSON.stringify(secret.body));
    const secretSeen = await owner.connection.waitFor(
      isMessage(secret.body.id),
    );
    assert.equal(secretSeen.d.content, "Only for you");
    assert.equal(secretSeen.d.flags, messageFlags.Ephemeral.toString());
    const { rows } = await server.pool.query(
      `select 1 from messages where id = $1`,
      [secret.body.id],
    );
    assert.equal(rows.length, 0);

    const edited = await server.request(
      "PATCH",
      `/interactions/${first.token}/replies/${secret.body.id}`,
      {
        headers: { authorization: `Bot ${botToken}` },
        body: { content: "Changed" },
      },
    );
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const update = await owner.connection.waitFor(
      (message) =>
        isEvent("MESSAGE_UPDATE")(message) && message.d.id === secret.body.id,
    );
    assert.equal(update.d.content, "Changed");

    const slow = await run();
    const late = await run();
    assert.equal((await answer(slow.token, { deferred: true })).status, 200);
    const deferred = await owner.connection.waitFor(
      isEvent("INTERACTION_DEFERRED"),
    );
    assert.equal(deferred.d.id, slow.id);

    await delay(3100);
    assert.equal((await answer(slow.token, { content: "Done" })).status, 201);
    assert.equal((await answer(late.token, { content: "Late" })).status, 400);

    await sendMessage("after the replies");
    assert.ok(
      !member.connection.unread.some(
        (message) => message.d?.id === secret.body.id,
      ),
    );
  });

  test("replies can carry buttons and menus", async () => {
    const listed = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/commands`,
      { token: ownerToken },
    );
    const ran = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/interactions`,
      {
        token: ownerToken,
        body: {
          commandId: listed.body.commands[0].id,
          options: [{ name: "who", value: USER_IDS.member }],
        },
      },
    );
    const { d: interaction } = await bot.waitFor(
      (message) =>
        isEvent("INTERACTION_CREATE")(message) && message.d.id === ran.body.id,
    );
    const answer = (
      components: unknown[],
      flags = "0",
      path = "",
      method = "POST",
    ) =>
      server.request(
        method,
        `/interactions/${interaction.token}/replies${path}`,
        {
          headers: { authorization: `Bot ${botToken}` },
          body: { content: "Sure?", flags, components },
        },
      );

    const yes = { type: 0, style: 2, label: "Yes", customId: "yes" };
    const docs = {
      type: 0,
      style: 4,
      label: "Docs",
      url: "https://mutualzz.com",
    };
    const pick = {
      type: 1,
      customId: "pick",
      options: [{ label: "Red", value: "red" }],
    };

    for (const refused of [
      [[yes, yes]],
      [[yes, pick]],
      [[]],
      [[{ ...docs, url: "javascript:alert(1)" }]],
      [[{ ...pick, maxValues: 2 }]],
      Array(6).fill([docs]),
    ])
      assert.equal((await answer(refused)).status, 400);

    const choices = await server.request(
      "POST",
      `/interactions/${interaction.token}/choices`,
      {
        headers: { authorization: `Bot ${botToken}` },
        body: { choices: [] },
      },
    );
    assert.equal(choices.status, 400);

    const reply = await answer([[yes, docs], [pick]]);
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    assert.deepEqual(reply.body.components, [
      [
        { ...yes, disabled: false },
        { ...docs, disabled: false },
      ],
      [
        {
          ...pick,
          minValues: 1,
          maxValues: 1,
          defaultValues: [],
          disabled: false,
        },
      ],
    ]);

    const secret = await answer([[yes]], messageFlags.Ephemeral.toString());
    assert.equal(secret.body.components[0][0].customId, "yes");

    const kept = await server.request(
      "PATCH",
      `/interactions/${interaction.token}/replies/${secret.body.id}`,
      {
        headers: { authorization: `Bot ${botToken}` },
        body: { content: "Still sure?" },
      },
    );
    assert.equal(kept.body.components.length, 1);

    const removed = await answer([], "0", `/${secret.body.id}`, "PATCH");
    assert.deepEqual(removed.body.components, []);
  });

  test("a bot gets the buttons people click", async () => {
    const listed = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/commands`,
      { token: memberToken },
    );
    const waitForInteraction = async (id: string) => {
      const { d: interaction } = await bot.waitFor(
        (message) =>
          isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
      );
      return interaction;
    };
    const answer = async (token: string, body: object) => {
      const reply = await server.request(
        "POST",
        `/interactions/${token}/replies`,
        { headers: { authorization: `Bot ${botToken}` }, body },
      );
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      return reply.body;
    };
    const click = (messageId: string, customId: string, token = memberToken) =>
      server.request("POST", `${messagesPath}/${messageId}/interactions`, {
        token,
        body: { customId },
      });

    const ran = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/interactions`,
      {
        token: memberToken,
        body: {
          commandId: listed.body.commands[0].id,
          options: [{ name: "who", value: USER_IDS.owner }],
        },
      },
    );
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
    const command = await waitForInteraction(ran.body.id);
    assert.equal(command.type, InteractionType.Command);

    const components = [
      [
        { type: 0, style: 2, label: "Yes", customId: "yes" },
        { type: 0, style: 3, label: "No", customId: "no", disabled: true },
      ],
      [
        {
          type: 1,
          customId: "pick",
          options: [{ label: "Red", value: "red" }],
        },
      ],
    ];
    const open = await answer(command.token, { content: "Sure?", components });
    const secret = await answer(command.token, {
      content: "Only you",
      flags: messageFlags.Ephemeral.toString(),
      components,
    });

    const clicked = await click(open.id, "yes", ownerToken);
    assert.equal(clicked.status, 201, JSON.stringify(clicked.body));
    const interaction = await waitForInteraction(clicked.body.id);
    assert.equal(interaction.type, InteractionType.Component);
    assert.equal(interaction.user.id, USER_IDS.owner);
    assert.notEqual(interaction.token, command.token);
    assert.deepEqual(interaction.component, {
      type: 0,
      customId: "yes",
      messageId: open.id,
    });

    const thanks = await answer(interaction.token, { content: "Thanks" });
    assert.equal(thanks.interaction ?? null, null);

    assert.equal((await click(open.id, "no")).status, 400);
    assert.equal((await click(open.id, "pick")).status, 400);
    assert.equal((await click(open.id, "missing")).status, 404);
    assert.equal((await click(await sendMessage("hi"), "yes")).status, 404);

    assert.equal((await click(secret.id, "yes", ownerToken)).status, 404);
    const secretClick = await click(secret.id, "yes");
    assert.equal(secretClick.status, 201, JSON.stringify(secretClick.body));
    const secretInteraction = await waitForInteraction(secretClick.body.id);
    assert.equal(secretInteraction.component.messageId, secret.id);
  });

  test("a bot changes the message a button is on", async () => {
    const member = await identify(server.gatewayUrl, memberToken);
    openConnections.push(member.connection);
    const asBot = async (
      method: string,
      path: string,
      body: object,
      status = 200,
    ) => {
      const response = await server.request(method, path, {
        headers: { authorization: `Bot ${botToken}` },
        body,
      });
      assert.equal(response.status, status, JSON.stringify(response.body));
      return response.body;
    };
    const click = async (messageId: string, customId: string) => {
      const clicked = await server.request(
        "POST",
        `${messagesPath}/${messageId}/interactions`,
        { token: memberToken, body: { customId } },
      );
      assert.equal(clicked.status, 201, JSON.stringify(clicked.body));
      const { d: interaction } = await bot.waitFor(
        (message) =>
          isEvent("INTERACTION_CREATE")(message) &&
          message.d.id === clicked.body.id,
      );
      return interaction as { id: string; token: string };
    };
    const waitForAnswer = (id: string) =>
      member.connection.waitFor(
        (message) =>
          isEvent("INTERACTION_SUCCESS")(message) && message.d.id === id,
      );
    const next = [[{ type: 0, style: 0, label: "Next", customId: "next" }]];
    const done = [
      [{ type: 0, style: 1, label: "Done", customId: "done", disabled: true }],
    ];

    const byPerson = await server.request("POST", messagesPath, {
      token: ownerToken,
      body: { content: "Fake", components: next },
    });
    assert.equal(byPerson.status, 403);

    const page = await asBot(
      "POST",
      messagesPath,
      { content: "Page 1", components: next },
      201,
    );
    assert.equal(page.components[0][0].customId, "next");

    const first = await click(page.id, "next");
    const updated = await asBot(
      "PATCH",
      `/interactions/${first.token}/message`,
      { content: "Page 2" },
    );
    assert.equal(updated.id, page.id);
    assert.equal(updated.content, "Page 2");
    assert.equal(updated.components[0][0].customId, "next");
    await waitForAnswer(first.id);

    const second = await click(page.id, "next");
    const secondPath = `/interactions/${second.token}/message`;
    await asBot("PATCH", secondPath, {}, 400);
    await asBot("PATCH", secondPath, { deferred: true });
    await waitForAnswer(second.id);
    await asBot("PATCH", secondPath, { deferred: true }, 400);

    const secret = await asBot(
      "POST",
      `/interactions/${second.token}/replies`,
      {
        content: "Only you",
        flags: messageFlags.Ephemeral.toString(),
        components: next,
      },
      201,
    );
    const third = await click(secret.id, "next");
    const secretUpdated = await asBot(
      "PATCH",
      `/interactions/${third.token}/message`,
      { components: done },
    );
    assert.equal(secretUpdated.id, secret.id);
    assert.equal(secretUpdated.content, "Only you");
    assert.equal(secretUpdated.components[0][0].disabled, true);
    const refused = await server.request(
      "POST",
      `${messagesPath}/${secret.id}/interactions`,
      { token: memberToken, body: { customId: "done" } },
    );
    assert.equal(refused.status, 400);

    const slow = await click(page.id, "next");
    const slowPath = `/interactions/${slow.token}/replies`;
    await asBot("POST", slowPath, { deferred: true });
    await member.connection.waitFor(
      (message) =>
        isEvent("INTERACTION_DEFERRED")(message) && message.d.id === slow.id,
    );
    const isSuccess = (message: GatewayMessage) =>
      isEvent("INTERACTION_SUCCESS")(message) && message.d.id === slow.id;
    await assert.rejects(member.connection.waitFor(isSuccess, 300));
    await asBot("POST", slowPath, { content: "Done" }, 201);
    await member.connection.waitFor(isSuccess);

    const edited = await asBot("PATCH", `${messagesPath}/${page.id}`, {
      components: done,
    });
    assert.equal(edited.content, "Page 2");
    assert.equal(edited.components[0][0].label, "Done");
  });

  test("a bot gets what people pick in a menu", async () => {
    const colors = {
      type: 1,
      customId: "colors",
      minValues: 0,
      maxValues: 2,
      options: ["red", "green", "blue"].map((value) => ({
        label: value,
        value,
      })),
    };
    const sent = await server.request("POST", messagesPath, {
      headers: { authorization: `Bot ${botToken}` },
      body: {
        content: "Pick",
        components: [
          [colors],
          [{ type: 2, customId: "member" }],
          [{ type: 3, customId: "role" }],
          [{ type: 4, customId: "channel" }],
          [{ type: 0, style: 0, label: "Save", customId: "save" }],
        ],
      },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));

    const pick = (customId: string, values?: string[], token = ownerToken) =>
      server.request("POST", `${messagesPath}/${sent.body.id}/interactions`, {
        token,
        body: { customId, values },
      });

    const refusedPicks: [string, string[]?][] = [
      ["colors", ["red", "green", "blue"]],
      ["colors", ["red", "red"]],
      ["colors", ["purple"]],
      ["member"],
      ["member", [USER_IDS.outsider]],
      ["member", ["red"]],
      ["role", [USER_IDS.owner]],
      ["channel", [SPACE_ID]],
      ["save", ["red"]],
    ];
    for (const [customId, values] of refusedPicks) {
      const refused = await pick(customId, values);
      assert.equal(refused.status, 400, `${customId} ${values}`);
    }

    const hidden = await pick("channel", [HIDDEN_CHANNEL_ID], memberToken);
    assert.equal(hidden.status, 400);

    const allowedPicks: [string, number, string[]][] = [
      ["colors", 1, ["blue", "red"]],
      ["colors", 1, []],
      ["member", 2, [USER_IDS.member]],
      ["role", 3, [SPACE_ID]],
      ["channel", 4, [OPEN_CHANNEL_ID]],
    ];
    for (const [customId, type, values] of allowedPicks) {
      const picked = await pick(customId, values);
      assert.equal(picked.status, 201, JSON.stringify(picked.body));
      const { d: interaction } = await bot.waitFor(
        (message) =>
          isEvent("INTERACTION_CREATE")(message) &&
          message.d.id === picked.body.id,
      );
      assert.deepEqual(interaction.component, {
        type,
        values,
        customId,
        messageId: sent.body.id,
      });
    }
  });

  test("a bot opens a modal and gets what people fill in", async () => {
    const member = await identify(server.gatewayUrl, memberToken);
    openConnections.push(member.connection);
    const asBot = (method: string, path: string, body: object) =>
      server.request(method, path, {
        headers: { authorization: `Bot ${botToken}` },
        body,
      });
    const waitForInteraction = async (id: string) => {
      const { d: interaction } = await bot.waitFor(
        (message) =>
          isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
      );
      return interaction;
    };
    const waitForUserEvent = async (event: string, id: string) => {
      const { d: payload } = await member.connection.waitFor(
        (message) => isEvent(event)(message) && message.d.id === id,
      );
      return payload;
    };
    const submit = (id: string, values: object[], token = memberToken) =>
      server.request("POST", `/interactions/modals/${id}`, {
        token,
        body: { values },
      });

    const page = await asBot("POST", messagesPath, {
      content: "Feedback",
      components: [[{ type: 0, style: 0, label: "Write", customId: "write" }]],
    });
    assert.equal(page.status, 201, JSON.stringify(page.body));

    const clicked = await server.request(
      "POST",
      `${messagesPath}/${page.body.id}/interactions`,
      { token: memberToken, body: { customId: "write" } },
    );
    assert.equal(clicked.status, 201, JSON.stringify(clicked.body));
    const click = await waitForInteraction(clicked.body.id);

    const name = { customId: "name", label: "Name", maxLength: 10 };
    const details = {
      customId: "details",
      label: "Details",
      style: 1,
      required: false,
      minLength: 5,
    };
    const modal = {
      customId: "feedback",
      title: "Feedback",
      fields: [name, details],
    };
    const modalPath = `/interactions/${click.token}/modal`;

    for (const fields of [
      [],
      [name, name],
      [{ ...name, value: "Longer than ten" }],
      [{ ...name, minLength: 11 }],
    ])
      assert.equal(
        (await asBot("POST", modalPath, { ...modal, fields })).status,
        400,
      );

    const opened = await asBot("POST", modalPath, modal);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    await waitForUserEvent("INTERACTION_SUCCESS", click.id);
    const shown = await waitForUserEvent("INTERACTION_MODAL_CREATE", click.id);
    assert.equal(shown.modal.title, "Feedback");
    assert.equal(shown.modal.fields[0].required, true);
    assert.equal((await asBot("POST", modalPath, modal)).status, 400);

    const nameValue = { customId: "name", value: "Azrael" };
    const other = await submit(click.id, [nameValue], ownerToken);
    assert.equal(other.status, 404);
    for (const values of [
      [],
      [{ customId: "name", value: " " }],
      [{ customId: "name", value: "Longer than ten" }],
      [nameValue, { customId: "details", value: "Hi" }],
      [nameValue, nameValue],
    ])
      assert.equal((await submit(click.id, values)).status, 400);

    const submitted = await submit(click.id, [nameValue]);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const submission = await waitForInteraction(submitted.body.id);
    assert.equal(submission.type, InteractionType.Modal);
    assert.equal(submission.user.id, USER_IDS.member);
    assert.deepEqual(submission.modal, {
      customId: "feedback",
      messageId: page.body.id,
      values: [
        { ...nameValue, type: ComponentType.TextInput },
        { customId: "details", type: ComponentType.TextInput, value: "" },
      ],
    });
    assert.equal((await submit(click.id, [nameValue])).status, 404);

    const submissionPath = `/interactions/${submission.token}`;
    const nested = await asBot("POST", `${submissionPath}/modal`, modal);
    assert.equal(nested.status, 400);
    const updated = await asBot("PATCH", `${submissionPath}/message`, {
      content: "Thanks",
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.id, page.body.id);
    await waitForUserEvent("INTERACTION_SUCCESS", submission.id);

    const listed = await server.request(
      "GET",
      `/channels/${OPEN_CHANNEL_ID}/commands`,
      { token: memberToken },
    );
    const ran = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/interactions`,
      {
        token: memberToken,
        body: {
          commandId: listed.body.commands[0].id,
          options: [{ name: "who", value: USER_IDS.owner }],
        },
      },
    );
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
    const command = await waitForInteraction(ran.body.id);
    const silent = { deferred: true };
    const commandPath = `/interactions/${command.token}`;
    assert.equal(
      (await asBot("PATCH", `${commandPath}/message`, silent)).status,
      400,
    );
    const fromCommand = await asBot("POST", `${commandPath}/modal`, modal);
    assert.equal(fromCommand.status, 200, JSON.stringify(fromCommand.body));

    const sent = await submit(command.id, [nameValue]);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const { token, modal: filled } = await waitForInteraction(sent.body.id);
    assert.equal(filled.messageId, undefined);
    const accepted = await asBot(
      "PATCH",
      `/interactions/${token}/message`,
      silent,
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    await waitForUserEvent("INTERACTION_SUCCESS", sent.body.id);
  });

  test("an opcode that isn't on the list closes the connection", async () => {
    const { connection } = await connectBot();
    connection.send(GatewayOpcodes.BookmarkList, { nonce: "1" });
    const { code } = await connection.closed;
    assert.equal(code, GatewayCloseCodes.MissingPermissions);
  });

  test("a kicked bot stops getting messages", async () => {
    const kicked = await server.request(
      "POST",
      `/spaces/${SPACE_ID}/members/${botId}/kick`,
      { token: ownerToken },
    );
    assert.equal(kicked.status, 200, JSON.stringify(kicked.body));
    await bot.waitFor(isEvent("SPACE_DELETE"));

    const missedId = await sendMessage("after the kick");
    await assert.rejects(bot.waitFor(isMessage(missedId), 1500));
  });

  test("resetting the token disconnects the bot", async () => {
    const reset = await server.request(
      "POST",
      `/applications/${botId}/bot/token`,
      { token: ownerToken },
    );
    assert.equal(reset.status, 200);
    assert.equal((await bot.closed).code, GatewayCloseCodes.ForceLogout);
    botToken = reset.body.token;
  });

  test("disabling the owner disconnects the bot", async () => {
    const { connection } = await connectBot();
    await server.pool.query(`update users set flags = 1 where id = $1`, [
      USER_IDS.admin,
    ]);
    const adminToken = (await server.login("admin")).body.token;
    const disabled = await server.request(
      "PATCH",
      `/staff/users/${USER_IDS.owner}/disabled`,
      { token: adminToken, body: { disabled: true, reason: "test" } },
    );
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    assert.equal((await connection.closed).code, GatewayCloseCodes.ForceLogout);
  });
});
