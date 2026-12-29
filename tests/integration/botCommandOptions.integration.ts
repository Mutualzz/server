import { InteractionType } from "@mutualzz/types";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  type GatewayConnection,
  type GatewayMessage,
  identify,
  isEvent,
} from "./gatewayClient.ts";
import {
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
let botToken: string;
let bot: GatewayConnection;
const openConnections: GatewayConnection[] = [];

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
  botToken = created.body.token;
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.ok(added.status < 300, JSON.stringify(added.body));

  bot = (await identify(server.gatewayUrl, `Bot ${botToken}`)).connection;
  openConnections.push(bot);
});

after(async () => {
  await Promise.all(openConnections.map((connection) => connection.close()));
  await server?.stop();
});

describe("command options", () => {
  test("a bot suggests values while people type", async () => {
    const headers = { authorization: `Bot ${botToken}` };
    const register = (option: object) =>
      server.request(
        "PUT",
        `/applications/${botId}/spaces/${SPACE_ID}/commands`,
        {
          headers,
          body: [
            {
              name: "play",
              description: "Play a song",
              options: [
                {
                  name: "song",
                  description: "Which song",
                  required: true,
                  type: 0,
                  ...option,
                },
                { name: "loud", description: "Play it loud", type: 3 },
                {
                  name: "speed",
                  description: "How fast",
                  type: 1,
                  autocomplete: true,
                },
              ],
            },
          ],
        },
      );

    const both = await register({
      autocomplete: true,
      choices: [{ name: "One", value: "one" }],
    });
    assert.equal(both.status, 400);

    const saved = await register({ autocomplete: true });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const commandId = saved.body[0].id;
    assert.equal(saved.body[0].options[0].autocomplete, true);

    const person = await identify(server.gatewayUrl, ownerToken);
    openConnections.push(person.connection);

    const ask = (body: object) =>
      server.request(
        "POST",
        `/channels/${OPEN_CHANNEL_ID}/interactions/autocomplete`,
        { token: ownerToken, body: { commandId, ...body } },
      );
    const answer = (token: string, choices: object[]) =>
      server.request("POST", `/interactions/${token}/choices`, {
        headers,
        body: { choices },
      });
    const received = async (id: string) =>
      (
        await bot.waitFor(
          (message: GatewayMessage) =>
            isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
        )
      ).d;

    assert.equal(
      (await ask({ focused: { name: "loud", value: "t" } })).status,
      400,
    );

    const asked = await ask({
      focused: { name: "song", value: "" },
      options: [{ name: "loud", value: true }],
    });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));

    const interaction = await received(asked.body.id);
    assert.equal(interaction.type, InteractionType.Autocomplete);
    assert.deepEqual(interaction.command, {
      id: commandId,
      name: "play",
      options: [
        { name: "song", type: 0, value: "", focused: true },
        { name: "loud", type: 3, value: true },
      ],
    });

    const reply = await server.request(
      "POST",
      `/interactions/${interaction.token}/replies`,
      { headers, body: { content: "Hi" } },
    );
    assert.equal(reply.status, 400);
    assert.equal(
      (await answer(interaction.token, [{ name: "One", value: 1 }])).status,
      400,
    );

    const choices = [{ name: "First song", value: "first" }];
    const answered = await answer(interaction.token, choices);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal((await answer(interaction.token, choices)).status, 404);

    const { d: suggested } = await person.connection.waitFor(
      isEvent("INTERACTION_AUTOCOMPLETE"),
    );
    assert.deepEqual(suggested, { id: asked.body.id, choices });

    const askedNumber = await ask({
      focused: { name: "speed", value: "fast" },
    });
    const { token: numberToken } = await received(askedNumber.body.id);
    assert.equal(
      (await answer(numberToken, [{ name: "Fast", value: 1.5 }])).status,
      400,
    );
    assert.equal(
      (await answer(numberToken, [{ name: "Fast", value: 2 }])).status,
      200,
    );

    await server.request(
      "PUT",
      `/applications/${botId}/spaces/${SPACE_ID}/commands`,
      { headers, body: [] },
    );
  });

  test("a command has subcommands and groups", async () => {
    const headers = { authorization: `Bot ${botToken}` };
    const register = (options: object[]) =>
      server.request(
        "PUT",
        `/applications/${botId}/spaces/${SPACE_ID}/commands`,
        {
          headers,
          body: [{ name: "music", description: "Music", options }],
        },
      );
    const song = { type: 0, name: "song", description: "Which song" };
    const play = {
      type: 7,
      name: "play",
      description: "Play a song",
      options: [{ ...song, required: true, autocomplete: true }],
    };
    const queue = {
      type: 8,
      name: "queue",
      description: "The queue",
      options: [{ type: 7, name: "clear", description: "Clear it" }],
    };

    for (const refused of [
      [play, song],
      [play, play],
      [{ ...queue, options: [] }],
      [{ ...queue, options: [queue] }],
      [{ ...play, options: [play] }],
    ])
      assert.equal((await register(refused)).status, 400);

    const saved = await register([play, queue]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const commandId = saved.body[0].id;
    assert.deepEqual(saved.body[0].options[1].options[0].options, []);

    const ask = (path: string, body: object) =>
      server.request(
        "POST",
        `/channels/${OPEN_CHANNEL_ID}/interactions${path}`,
        { token: ownerToken, body: { commandId, ...body } },
      );
    const received = async (id: string) =>
      (
        await bot.waitFor(
          (message: GatewayMessage) =>
            isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
        )
      ).d;

    for (const [subcommand, message] of [
      [[], "Pick a subcommand of /music"],
      [["queue"], "Pick a subcommand of /music queue"],
      [["stop"], "/music has no subcommand called stop"],
      [["play", "now"], "/music play has no subcommand called now"],
      [["play"], "song is required"],
    ] as const) {
      const refused = await ask("", { subcommand });
      assert.equal(refused.status, 400, message);
      assert.match(JSON.stringify(refused.body), new RegExp(message));
    }

    const asked = await ask("/autocomplete", {
      subcommand: ["play"],
      focused: { name: "song", value: "mo" },
    });
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const typed = await received(asked.body.id);
    assert.deepEqual(typed.command.options, [
      {
        name: "play",
        type: 7,
        options: [{ name: "song", type: 0, value: "mo", focused: true }],
      },
    ]);
    const answered = await server.request(
      "POST",
      `/interactions/${typed.token}/choices`,
      { headers, body: { choices: [{ name: "Moon", value: "moon" }] } },
    );
    assert.equal(answered.status, 200, JSON.stringify(answered.body));

    const ran = await ask("", { subcommand: ["queue", "clear"] });
    assert.equal(ran.status, 201, JSON.stringify(ran.body));
    const interaction = await received(ran.body.id);
    assert.deepEqual(interaction.command, {
      id: commandId,
      type: 0,
      name: "music",
      options: [
        {
          name: "queue",
          type: 8,
          options: [{ name: "clear", type: 7, options: [] }],
        },
      ],
    });

    const reply = await server.request(
      "POST",
      `/interactions/${interaction.token}/replies`,
      { headers, body: { content: "Cleared" } },
    );
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    assert.equal(reply.body.interaction.commandName, "music queue clear");

    await server.request(
      "PUT",
      `/applications/${botId}/spaces/${SPACE_ID}/commands`,
      { headers, body: [] },
    );
  });

  test("options have limits, kinds and richer choices", async () => {
    const headers = { authorization: `Bot ${botToken}` };
    const register = (options: object[]) =>
      server.request(
        "PUT",
        `/applications/${botId}/spaces/${SPACE_ID}/commands`,
        {
          headers,
          body: [{ name: "post", description: "Post", options }],
        },
      );
    await server.pool.query(
      `insert into expressions (id, type, name, "assetHash", "authorId", "spaceId")
       values ('9001', 0, 'party', 'a_hash', $1, $2)`,
      [USER_IDS.owner, SPACE_ID],
    );
    const text = { type: 0, name: "title", description: "Title" };
    const choice = { name: "Red", value: "red", description: "Like a tomato" };
    const pick = {
      ...text,
      name: "color",
      choices: [{ ...choice, emoji: { id: "9001" } }],
    };

    for (const refused of [
      { ...text, minLength: 5, maxLength: 4 },
      { ...text, maxLength: 2001 },
      { ...text, type: 5, channelTypes: [99] },
      { ...pick, choices: [{ ...choice, emoji: { id: "9999" } }] },
      { ...pick, choices: [{ ...choice, emoji: { name: "fire" } }] },
    ])
      assert.equal((await register([refused])).status, 400);

    const saved = await register([
      { ...text, minLength: 3, maxLength: 5, autocomplete: true },
      { type: 5, name: "where", description: "Where", channelTypes: [1] },
      { type: 9, name: "who", description: "Who" },
      pick,
    ]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const party = { id: "9001", name: "party", animated: true };
    assert.deepEqual(saved.body[0].options[3].choices, [
      { ...choice, emoji: party },
    ]);

    const commandId = saved.body[0].id;
    const run = (name: string, value: string) =>
      server.request("POST", `/channels/${OPEN_CHANNEL_ID}/interactions`, {
        token: ownerToken,
        body: { commandId, options: [{ name, value }] },
      });
    const received = async (id: string) =>
      (
        await bot.waitFor(
          (message: GatewayMessage) =>
            isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
        )
      ).d;

    for (const [name, value, message] of [
      ["title", "ab", "title must have at least 3 characters"],
      ["where", OPEN_CHANNEL_ID, "where must be another kind of channel"],
    ]) {
      const refused = await run(name, value);
      assert.equal(refused.status, 400, message);
      assert.match(JSON.stringify(refused.body), new RegExp(message));
    }
    for (const [value, isRole] of [
      [SPACE_ID, true],
      [USER_IDS.member, false],
    ] as const) {
      const ran = await run("who", value);
      assert.equal(ran.status, 201, JSON.stringify(ran.body));
      assert.deepEqual((await received(ran.body.id)).command.options, [
        { name: "who", type: 9, value, isRole },
      ]);
    }

    const asked = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/interactions/autocomplete`,
      {
        token: ownerToken,
        body: { commandId, focused: { name: "title", value: "" } },
      },
    );
    const { token } = await received(asked.body.id);
    const person = (await identify(server.gatewayUrl, ownerToken)).connection;
    openConnections.push(person);
    const answered = await server.request(
      "POST",
      `/interactions/${token}/choices`,
      {
        headers,
        body: { choices: [{ ...choice, emoji: { id: "9001" } }] },
      },
    );
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    const { d: suggested } = await person.waitFor(
      isEvent("INTERACTION_AUTOCOMPLETE"),
    );
    assert.deepEqual(suggested.choices, [{ ...choice, emoji: party }]);
  });

  test("options take dates, colors and emojis", async () => {
    const headers = { authorization: `Bot ${botToken}` };
    const register = (options: object[]) =>
      server.request(
        "PUT",
        `/applications/${botId}/spaces/${SPACE_ID}/commands`,
        {
          headers,
          body: [{ name: "plan", description: "Plan", options }],
        },
      );
    const day = { type: 10, name: "day", description: "Day", style: 1 };
    const time = { type: 10, name: "time", description: "Time" };

    for (const refused of [
      { ...day, min: "tomorrow" },
      { ...day, min: "2027-02-01", max: "2027-01-01" },
      { ...time, min: "2027-02-01" },
    ])
      assert.equal((await register([refused])).status, 400);

    const saved = await register([
      { ...day, min: "2027-01-01", max: "2027-01-31" },
      { ...time, max: "2027-03-14T18:00:00+02:00" },
      { type: 11, name: "color", description: "Color" },
      { type: 12, name: "emoji", description: "Emoji" },
      { type: 0, name: "note", description: "Note", autocomplete: true },
    ]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body[0].options[1].style, 0);
    assert.equal(saved.body[0].options[1].max, "2027-03-14T16:00:00.000Z");

    const ask = (name: string, value: unknown) =>
      server.request(
        "POST",
        `/channels/${OPEN_CHANNEL_ID}/interactions/autocomplete`,
        {
          token: ownerToken,
          body: {
            commandId: saved.body[0].id,
            options: [{ name, value }],
            focused: { name: "note", value: "" },
          },
        },
      );

    for (const [name, value] of [
      ["day", "2027-02-01"],
      ["day", "2027-01-01T10:00:00Z"],
      ["day", 5],
      ["time", "2027-01-01"],
      ["time", "2027-03-14T17:00:00Z"],
      ["color", "red"],
      ["emoji", "fire"],
      ["emoji", "9999"],
    ])
      assert.equal((await ask(String(name), value)).status, 400, String(value));

    for (const [name, sent, received] of [
      ["day", "2027-01-31", { value: "2027-01-31" }],
      [
        "time",
        "2027-01-01T10:00:00+02:00",
        { value: "2027-01-01T08:00:00.000Z" },
      ],
      ["color", "#FF0000", { value: "#ff0000" }],
      [
        "emoji",
        "\u{1F525}",
        { value: "\u{1F525}", emoji: { name: "\u{1F525}" } },
      ],
      [
        "emoji",
        "9001",
        { value: "9001", emoji: { id: "9001", name: "party", animated: true } },
      ],
    ] as const) {
      const asked = await ask(name, sent);
      assert.equal(asked.status, 201, JSON.stringify(asked.body));
      const { d: interaction } = await bot.waitFor(
        (message: GatewayMessage) =>
          isEvent("INTERACTION_CREATE")(message) &&
          message.d.id === asked.body.id,
      );
      const { type, ...option } = interaction.command.options[0];
      assert.deepEqual(option, { name, ...received });
    }
  });
});
