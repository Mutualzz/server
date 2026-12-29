import {
  ButtonStyle,
  ChannelType,
  ComponentType,
  DatePickerStyle,
  OverflowItemStyle,
} from "@mutualzz/types";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type GatewayConnection, identify, isEvent } from "./gatewayClient.ts";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const TOO_MANY_REQUESTS = 429;
const SPACE_EMOJI_ID = "9001";
const OTHER_EMOJI_ID = "9002";
const OTHER_SPACE_ID = "1600";

const messagesPath = `/channels/${OPEN_CHANNEL_ID}/messages`;
const storedKeys: string[] = [];
const storage = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    if (request.method === "PUT")
      storedKeys.push(new URL(request.url!, "http://storage").pathname);
    response.end();
  });
});

let server: TestServer;
let ownerToken: string;
let memberToken: string;
let botToken: string;
let bot: GatewayConnection;

const retryWhenLimited = async <Response extends { status: number }>(
  send: () => Promise<Response>,
): Promise<Response> => {
  const response = await send();
  if (response.status !== TOO_MANY_REQUESTS) return response;
  await delay(500);
  return retryWhenLimited(send);
};

const asBot = (method: string, path: string, body: object) =>
  retryWhenLimited(() =>
    server.request(method, path, {
      headers: { authorization: `Bot ${botToken}` },
      body,
    }),
  );

const sendComponents = (components: unknown[]) =>
  asBot("POST", messagesPath, { content: "Pick", components });

const interact = (messageId: string, customId: string, values?: string[]) =>
  retryWhenLimited(() =>
    server.request("POST", `${messagesPath}/${messageId}/interactions`, {
      token: memberToken,
      body: { customId, values },
    }),
  );

const waitForInteraction = async (id: string) => {
  const { d: interaction } = await bot.waitFor(
    (message) => isEvent("INTERACTION_CREATE")(message) && message.d.id === id,
  );
  return interaction;
};

const pick = async (messageId: string, customId: string, values?: string[]) => {
  const picked = await interact(messageId, customId, values);
  assert.equal(picked.status, 201, JSON.stringify(picked.body));
  const { component } = await waitForInteraction(picked.body.id);
  const { messageId: _messageId, customId: _customId, ...data } = component;
  return data;
};

const openModal = async (fields: object[]) => {
  const page = await sendComponents([
    [{ type: ComponentType.Button, style: 0, label: "Open", customId: "open" }],
  ]);
  const clicked = await interact(page.body.id, "open");
  const { token } = await waitForInteraction(clicked.body.id);
  const opened = await asBot("POST", `/interactions/${token}/modal`, {
    customId: "modal",
    title: "Modal",
    fields,
  });
  return { id: clicked.body.id as string, opened };
};

const submit = (id: string, values: object[]) =>
  retryWhenLimited(() =>
    server.request("POST", `/interactions/modals/${id}`, {
      token: memberToken,
      body: { values },
    }),
  );

const submitFiles = async (
  id: string,
  values: object[],
  files: [string, string][],
) => {
  const form = new FormData();
  form.append("values", JSON.stringify(values));
  for (const [fieldName, filename] of files)
    form.append(
      fieldName,
      new Blob([new Uint8Array(100)], { type: "audio/mpeg" }),
      filename,
    );
  const response = await fetch(`${server.restUrl}/interactions/modals/${id}`, {
    method: "POST",
    headers: { authorization: `Bearer ${memberToken}` },
    body: form,
  });
  return { status: response.status, body: await response.json() };
};

before(async () => {
  storage.listen(0, "127.0.0.1");
  await once(storage, "listening");
  const { port } = storage.address() as AddressInfo;
  server = await startTestServer({
    realtime: true,
    storageUrl: `http://127.0.0.1:${port}`,
  });
  await seed(server);
  await server.pool.query(
    `insert into spaces (id, name, "ownerId") values ($1, 'Other', $2)`,
    [OTHER_SPACE_ID, USER_IDS.owner],
  );
  await server.pool.query(
    `insert into expressions (id, type, name, "assetHash", "authorId", "spaceId")
     values ($1, 0, 'party', 'a_hash', $3, $4), ($2, 0, 'far', 'hash', $3, $5)`,
    [SPACE_EMOJI_ID, OTHER_EMOJI_ID, USER_IDS.owner, SPACE_ID, OTHER_SPACE_ID],
  );
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;

  const application = await server.request("POST", "/applications", {
    token: ownerToken,
    body: { name: "Helper" },
  });
  const botId = application.body.id;
  const created = await server.request("POST", `/applications/${botId}/bot`, {
    token: ownerToken,
  });
  botToken = created.body.token;
  const added = await server.request("POST", `/spaces/${SPACE_ID}/bots`, {
    token: ownerToken,
    body: { applicationId: botId, permissions: "0" },
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  bot = (await identify(server.gatewayUrl, `Bot ${botToken}`)).connection;
});

after(async () => {
  await bot?.close();
  await server?.stop();
  storage.close();
});

describe("bot components", () => {
  test("buttons take normal and custom emojis", async () => {
    const button = {
      type: ComponentType.Button,
      style: ButtonStyle.Primary,
      customId: "party",
    };

    for (const refused of [
      button,
      { ...button, emoji: { name: "fire" } },
      { ...button, emoji: { name: "\u{1F525}\u{1F525}" } },
      { ...button, emoji: { id: "123" } },
    ])
      assert.equal((await sendComponents([[refused]])).status, 400);

    const external = { ...button, emoji: { id: OTHER_EMOJI_ID } };
    assert.equal((await sendComponents([[external]])).status, 403);

    const sent = await sendComponents([
      [
        { ...button, emoji: { id: SPACE_EMOJI_ID } },
        {
          ...button,
          customId: "fire",
          label: "Fire",
          emoji: { name: "\u{1F525}" },
        },
      ],
    ]);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const [party, fire] = sent.body.components[0];
    assert.deepEqual(party.emoji, {
      id: SPACE_EMOJI_ID,
      name: "party",
      animated: true,
    });
    assert.deepEqual(fire.emoji, { name: "\u{1F525}" });

    const again = await asBot("PATCH", `${messagesPath}/${sent.body.id}`, {
      components: sent.body.components,
    });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual(again.body.components, sent.body.components);
  });

  test("menus have default values and channel types", async () => {
    const colors = {
      type: ComponentType.StringMenu,
      customId: "colors",
      options: [
        { label: "Red", value: "red", emoji: { name: "\u{1F534}" } },
        { label: "Blue", value: "blue" },
      ],
    };
    for (const defaultValues of [["green"], ["red", "blue"], ["red", "red"]])
      assert.equal(
        (await sendComponents([[{ ...colors, defaultValues }]])).status,
        400,
      );

    const sent = await sendComponents([
      [{ ...colors, defaultValues: ["blue"] }],
      [
        {
          type: ComponentType.ChannelMenu,
          customId: "text",
          channelTypes: [ChannelType.Text],
          defaultValues: [OPEN_CHANNEL_ID],
        },
      ],
      [
        {
          type: ComponentType.ChannelMenu,
          customId: "voice",
          channelTypes: [ChannelType.Voice],
        },
      ],
      [
        {
          type: ComponentType.MentionableMenu,
          customId: "who",
          maxValues: 3,
        },
      ],
    ]);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.deepEqual(sent.body.components[0][0].defaultValues, ["blue"]);

    const messageId = sent.body.id;
    assert.deepEqual(await pick(messageId, "text", [OPEN_CHANNEL_ID]), {
      type: ComponentType.ChannelMenu,
      values: [OPEN_CHANNEL_ID],
    });
    const wrongType = await interact(messageId, "voice", [OPEN_CHANNEL_ID]);
    assert.equal(wrongType.status, 400);

    const values = [USER_IDS.owner, SPACE_ID];
    assert.deepEqual(await pick(messageId, "who", values), {
      type: ComponentType.MentionableMenu,
      values,
      userIds: [USER_IDS.owner],
      roleIds: [SPACE_ID],
    });
    const stranger = await interact(messageId, "who", [USER_IDS.outsider]);
    assert.equal(stranger.status, 400);
  });

  test("overflow menus sit next to buttons", async () => {
    const item = (customId: string, more = {}) => ({
      label: customId,
      customId,
      ...more,
    });
    const overflow = (...groups: object[]) => ({
      type: ComponentType.OverflowMenu,
      groups,
    });
    const button = {
      type: ComponentType.Button,
      style: 0,
      label: "Warn",
      customId: "warn",
    };

    for (const refused of [
      overflow(),
      overflow({ items: [] }),
      overflow({ items: Array.from({ length: 9 }, (_, i) => item(`${i}`)) }),
      overflow({ items: [item("warn")] }),
      overflow({
        items: [
          { label: "Bad", style: OverflowItemStyle.Link, url: "javascript:1" },
        ],
      }),
    ])
      assert.equal((await sendComponents([[button, refused]])).status, 400);

    const sent = await sendComponents([
      [
        button,
        overflow(
          {
            label: "More",
            items: [
              item("kick"),
              item("ban", { style: OverflowItemStyle.Danger, disabled: true }),
            ],
          },
          {
            items: [
              {
                label: "Site",
                style: OverflowItemStyle.Link,
                url: "https://mutualzz.com",
              },
            ],
          },
        ),
      ],
    ]);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.deepEqual(await pick(sent.body.id, "kick"), {
      type: ComponentType.OverflowItem,
    });
    assert.equal((await interact(sent.body.id, "ban")).status, 400);
  });

  test("dates and emojis can be picked on a message", async () => {
    const day = {
      type: ComponentType.DatePicker,
      style: DatePickerStyle.Date,
      customId: "day",
    };
    for (const refused of [
      { ...day, value: "tomorrow" },
      { ...day, value: "2027-01-01T10:00:00Z" },
      { ...day, min: "2027-01-02", max: "2027-01-01" },
      { ...day, max: "2027-01-01", value: "2027-01-02" },
    ])
      assert.equal((await sendComponents([[refused]])).status, 400);

    const sent = await sendComponents([
      [{ ...day, min: "2027-01-01", max: "2027-01-31" }],
      [{ type: ComponentType.DatePicker, customId: "time" }],
      [{ type: ComponentType.EmojiPicker, customId: "emoji" }],
    ]);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const messageId = sent.body.id;

    assert.deepEqual(await pick(messageId, "day", ["2027-01-31"]), {
      type: ComponentType.DatePicker,
      value: "2027-01-31",
    });
    assert.deepEqual(
      await pick(messageId, "time", ["2027-01-01T12:00:00+02:00"]),
      { type: ComponentType.DatePicker, value: "2027-01-01T10:00:00.000Z" },
    );
    assert.deepEqual(await pick(messageId, "emoji", [SPACE_EMOJI_ID]), {
      type: ComponentType.EmojiPicker,
      emoji: { id: SPACE_EMOJI_ID, name: "party", animated: true },
    });
    assert.deepEqual(await pick(messageId, "emoji", ["\u{1F525}"]), {
      type: ComponentType.EmojiPicker,
      emoji: { name: "\u{1F525}" },
    });

    for (const [customId, values, status] of [
      ["day", ["2027-02-01"], 400],
      ["day", ["nope"], 400],
      ["day", undefined, 400],
      ["emoji", ["fire"], 400],
      ["emoji", [OTHER_EMOJI_ID], 403],
    ] as const) {
      const refused = await interact(
        messageId,
        customId,
        values && [...values],
      );
      assert.equal(refused.status, status, `${customId} ${values}`);
    }
  });

  test("modals take menus, choices, colors and dates", async () => {
    const options = [
      { label: "One", value: "one" },
      { label: "Two", value: "two" },
    ];
    const radio = {
      type: ComponentType.RadioGroup,
      customId: "radio",
      label: "Radio",
      options,
    };
    for (const refused of [
      { ...radio, value: "three" },
      { ...radio, options: [] },
      { ...radio, type: ComponentType.Button },
      { ...radio, type: ComponentType.ColorPicker, value: "red" },
      { ...radio, type: ComponentType.FileUpload, fileTypes: ["pdf"] },
      { ...radio, type: ComponentType.CheckboxGroup, maxValues: 3 },
    ])
      assert.equal((await openModal([refused])).opened.status, 400);

    const { id, opened } = await openModal([
      radio,
      {
        type: ComponentType.CheckboxGroup,
        customId: "checks",
        label: "Checks",
        options,
      },
      { type: ComponentType.Checkbox, customId: "agree", label: "Agree" },
      {
        type: ComponentType.ColorPicker,
        customId: "color",
        label: "Color",
        required: false,
      },
      { type: ComponentType.UserMenu, customId: "who", label: "Who" },
    ]);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    const answers = [
      { customId: "radio", value: "two" },
      { customId: "checks", values: ["one", "two"] },
      { customId: "who", values: [USER_IDS.owner] },
    ];
    const without = (customId: string) =>
      answers.filter((answer) => answer.customId !== customId);
    for (const refused of [
      without("radio"),
      without("checks"),
      without("who"),
      [...without("radio"), { customId: "radio", value: "three" }],
      [...without("checks"), { customId: "checks", values: ["three"] }],
      [...without("who"), { customId: "who", values: [USER_IDS.outsider] }],
      [...answers, { customId: "color", value: "red" }],
      [...answers, { customId: "agree", value: "yes" }],
    ])
      assert.equal(
        (await submit(id, refused)).status,
        400,
        JSON.stringify(refused),
      );

    const submitted = await submit(id, [
      ...answers,
      { customId: "color", value: "#FF0000" },
    ]);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const { modal } = await waitForInteraction(submitted.body.id);
    assert.deepEqual(modal.values, [
      { customId: "radio", type: ComponentType.RadioGroup, value: "two" },
      {
        customId: "checks",
        type: ComponentType.CheckboxGroup,
        values: ["one", "two"],
      },
      { customId: "agree", type: ComponentType.Checkbox, value: false },
      { customId: "color", type: ComponentType.ColorPicker, value: "#ff0000" },
      {
        customId: "who",
        type: ComponentType.UserMenu,
        values: [USER_IDS.owner],
      },
    ]);
  });

  test("modals take files, which are deleted after a day", async () => {
    const { id, opened } = await openModal([
      { customId: "title", label: "Title" },
      {
        type: ComponentType.FileUpload,
        customId: "songs",
        label: "Songs",
        maxValues: 2,
        fileTypes: [".mp3"],
      },
    ]);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));

    const title = [{ customId: "title", value: "Mixtape" }];
    const song: [string, string] = ["file-1", "song.mp3"];
    for (const files of [
      [],
      [song, song, song],
      [["file-1", "song.wav"]],
      [song, ["file-0", "song.mp3"]],
    ] as [string, string][][])
      assert.equal((await submitFiles(id, title, files)).status, 400);
    assert.equal(storedKeys.length, 0);

    const submitted = await submitFiles(id, title, [song, song]);
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
    const { modal } = await waitForInteraction(submitted.body.id);
    const [, songs] = modal.values;
    assert.equal(songs.files.length, 2);
    assert.equal(songs.files[0].filename, "song.mp3");
    assert.equal(storedKeys.length, 2);

    const { rows } = await server.pool.query(
      `select "folderId", "nextAttemptAt" > now() + interval '23 hours' as "isLater"
       from storage_deletions`,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].isLater, true);
    assert.ok(songs.files[0].url.includes(`/${rows[0].folderId}/`));
    assert.equal((await submitFiles(id, title, [song])).status, 404);
  });
});
