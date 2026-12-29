import { ApplicationCommandOptionType } from "@mutualzz/types";
import { permissionFlags } from "@mutualzz/bitfield";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

const { String: TextOption, File: FileOption } = ApplicationCommandOptionType;

const storedKeys: string[] = [];
const storage = createServer((request, response) => {
  if (request.method === "PUT") storedKeys.push(request.url ?? "");
  request.resume();
  request.on("end", () => response.end());
});

let server: TestServer;
let ownerToken: string;
let memberToken: string;
let botId: string;
let botHeaders: Record<string, string>;
let bot: GatewayConnection;

const register = (command: object) =>
  server.request("PUT", `/applications/${botId}/spaces/${SPACE_ID}/commands`, {
    headers: botHeaders,
    body: [{ name: "upload", description: "Send a file", ...command }],
  });

const fileOption = (name: string, more: object = {}) => ({
  name,
  description: "A file",
  type: FileOption,
  ...more,
});

const run = async (
  commandId: string,
  options: object[],
  filenames: string[],
  { subcommand = [] as string[], token = ownerToken } = {},
) => {
  const form = new FormData();
  form.append("commandId", commandId);
  form.append("options", JSON.stringify(options));
  form.append("subcommand", JSON.stringify(subcommand));
  for (const filename of filenames)
    form.append(
      "attachments",
      new Blob([new Uint8Array(100)], { type: "audio/mpeg" }),
      filename,
    );
  const response = await fetch(
    `${server.restUrl}/channels/${OPEN_CHANNEL_ID}/interactions`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    },
  );
  return { status: response.status, body: await response.json() };
};

const received = async (id: string) =>
  (
    await bot.waitFor(
      (message: GatewayMessage) =>
        isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
    )
  ).d.command;

before(async () => {
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  const { port } = storage.address() as AddressInfo;
  server = await startTestServer({
    realtime: true,
    storageUrl: `http://127.0.0.1:${port}`,
  });
  await seed(server);
  await server.pool.query(`update roles set allow = allow | $1 where id = $2`, [
    permissionFlags.UseApplicationCommands,
    SPACE_ID,
  ]);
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
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.ok(added.status < 300, JSON.stringify(added.body));
  bot = (await identify(server.gatewayUrl, botHeaders.authorization))
    .connection;
});

after(async () => {
  await bot?.close();
  await server?.stop();
  storage.close();
});

describe("file options", () => {
  test("a command takes files, which are deleted after a day", async () => {
    const saved = await register({
      cooldown: 60,
      options: [
        fileOption("song", { required: true, fileTypes: [".mp3"] }),
        { name: "note", description: "A note", type: TextOption },
        fileOption("cover"),
      ],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const [{ id, options }] = saved.body;
    assert.deepEqual(options[0].fileTypes, [".mp3"]);

    const song = { name: "song", value: 0 };
    for (const [sent, filenames] of [
      [[], []],
      [[song], []],
      [[song], ["song.wav"]],
      [[song], ["song.mp3", "extra.mp3"]],
      [[song, { name: "cover", value: 0 }], ["song.mp3"]],
      [[{ name: "song", value: "song.mp3" }], ["song.mp3"]],
    ] as [object[], string[]][])
      assert.equal((await run(id, sent, filenames)).status, 400);
    assert.equal(storedKeys.length, 0);

    const used = await run(
      id,
      [
        { name: "cover", value: 0 },
        { name: "note", value: "Hello" },
        { name: "song", value: 1 },
      ],
      ["cover.mp3", "song.mp3"],
    );
    assert.equal(used.status, 201, JSON.stringify(used.body));

    const command = await received(used.body.id);
    const [sentSong, note, cover] = command.options;
    assert.equal(sentSong.file.filename, "song.mp3");
    assert.equal(sentSong.value, sentSong.file.id);
    assert.equal(cover.file.filename, "cover.mp3");
    assert.deepEqual(note, { name: "note", type: TextOption, value: "Hello" });
    assert.equal(storedKeys.length, 2);

    const { rows } = await server.pool.query(
      `select "folderId", "nextAttemptAt" > now() + interval '23 hours' as "isLater"
       from storage_deletions`,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].isLater, true);
    assert.ok(sentSong.file.url.includes(`/${rows[0].folderId}/`));

    assert.equal((await run(id, [song], ["song.mp3"])).status, 429);
    assert.equal(storedKeys.length, 2);
  });

  test("options with maxValues take several values", async () => {
    const people = (more: object) => ({
      name: "people",
      description: "Who",
      type: ApplicationCommandOptionType.Mentionable,
      maxValues: 2,
      ...more,
    });
    const colors = {
      name: "colors",
      description: "Which colors",
      type: TextOption,
      maxValues: 2,
      choices: ["red", "green", "blue"].map((name) => ({ name, value: name })),
    };
    for (const refused of [
      people({ maxValues: 1 }),
      people({ maxValues: 26 }),
      { ...colors, choices: undefined },
      fileOption("songs", { maxValues: 11 }),
    ])
      assert.equal((await register({ options: [refused] })).status, 400);
    assert.equal(
      (
        await register({
          options: [fileOption("songs", { maxValues: 10 }), fileOption("one")],
        })
      ).status,
      400,
    );

    const saved = await register({
      options: [
        people({}),
        colors,
        fileOption("songs", { maxValues: 3 }),
        { name: "who", description: "One", type: 4 },
      ],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const [{ id }] = saved.body;

    for (const sent of [
      { name: "people", value: [USER_IDS.owner, SPACE_ID, USER_IDS.member] },
      { name: "people", value: [USER_IDS.owner, USER_IDS.owner] },
      { name: "people", value: [USER_IDS.owner, "1"] },
      { name: "people", value: [] },
      { name: "colors", value: ["red", "pink"] },
      { name: "who", value: [USER_IDS.owner, USER_IDS.member] },
    ])
      assert.equal(
        (await run(id, [sent], [], { token: memberToken })).status,
        400,
        sent.name,
      );

    const used = await run(
      id,
      [
        { name: "people", value: [USER_IDS.owner, SPACE_ID] },
        { name: "colors", value: "blue" },
        { name: "songs", value: [1, 0] },
        { name: "who", value: USER_IDS.member },
      ],
      ["one.mp3", "two.mp3"],
      { token: memberToken },
    );
    assert.equal(used.status, 201, JSON.stringify(used.body));
    const [sentPeople, sentColors, songs, who] = (await received(used.body.id))
      .options;
    assert.deepEqual(sentPeople.values, [USER_IDS.owner, SPACE_ID]);
    assert.deepEqual(sentPeople.userIds, [USER_IDS.owner]);
    assert.deepEqual(sentPeople.roleIds, [SPACE_ID]);
    assert.deepEqual(sentColors.values, ["blue"]);
    assert.deepEqual(
      songs.files.map((file: { filename: string }) => file.filename),
      ["two.mp3", "one.mp3"],
    );
    assert.equal(songs.values[0], songs.files[0].id);
    assert.equal(who.value, USER_IDS.member);
  });

  test("subcommands take files, and a command can't ask for too many", async () => {
    const tooMany = Array.from({ length: 11 }, (_file, index) =>
      fileOption(`file${index}`),
    );
    assert.equal((await register({ options: tooMany })).status, 400);
    assert.equal(
      (
        await register({
          options: [fileOption("song", { fileTypes: ["pdf"] })],
        })
      ).status,
      400,
    );

    const saved = await register({
      options: [
        {
          type: ApplicationCommandOptionType.Subcommand,
          name: "song",
          description: "Send a song",
          options: [fileOption("file")],
        },
      ],
    });
    const used = await run(
      saved.body[0].id,
      [{ name: "file", value: 0 }],
      ["song.mp3"],
      { subcommand: ["song"] },
    );
    assert.equal(used.status, 201, JSON.stringify(used.body));
    const { options } = await received(used.body.id);
    assert.equal(options[0].options[0].file.filename, "song.mp3");
  });
});
