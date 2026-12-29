import { COMMAND_LOCALES, type LocalizableText } from "@mutualzz/types";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import {
  OPEN_CHANNEL_ID,
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
} from "./testServer.ts";

let server: TestServer;
let ownerToken: string;
let botId: string;
let botHeaders: Record<string, string>;

const register = (commands: object[]) =>
  server.request("PUT", `/applications/${botId}/commands`, {
    headers: botHeaders,
    body: commands,
  });

const list = async (query = "") => {
  const { status, body } = await server.request(
    "GET",
    `/channels/${OPEN_CHANNEL_ID}/commands${query}`,
    { token: ownerToken },
  );
  assert.equal(status, 200, JSON.stringify(body));
  return body.commands;
};

const play = {
  name: "play",
  nameLocalizations: { de: "spielen", ja: "再生" },
  description: "Play a song",
  descriptionLocalizations: { de: "Spielt einen Song ab" },
  options: [
    {
      type: 0,
      name: "speed",
      nameLocalizations: { de: "tempo" },
      description: "How fast",
      choices: [
        {
          name: "Slow",
          nameLocalizations: { de: "Langsam" },
          value: "slow",
        },
      ],
    },
  ],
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
});

after(async () => {
  await server?.stop();
});

describe("translated commands", () => {
  test("the languages match the ones the apps have", () => {
    const languages = readdirSync(
      new URL("../../../../packages/i18n/src/locales", import.meta.url),
    );
    assert.deepEqual([...COMMAND_LOCALES].sort(), languages.sort());
  });

  test("people get the names in their language", async () => {
    const saved = await register([
      play,
      { type: 1, name: "Info", nameLocalizations: { de: "Über Person" } },
    ]);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const own = saved.body.find(({ type }: { type: number }) => type === 0);
    assert.deepEqual(own.nameLocalizations, play.nameLocalizations);
    assert.deepEqual(
      own.options[0].choices[0].nameLocalizations,
      play.options[0].choices[0].nameLocalizations,
    );

    const find = (commands: (LocalizableText & { name: string })[]) =>
      commands.find(({ name }) => name === "play") as any;
    const german = await list("?locale=de");
    const translated = find(german);
    assert.equal(translated.nameLocalized, "spielen");
    assert.equal(translated.descriptionLocalized, "Spielt einen Song ab");
    assert.equal(translated.nameLocalizations, undefined);
    const [option] = translated.options;
    assert.equal(option.name, "speed");
    assert.equal(option.nameLocalized, "tempo");
    assert.equal(option.descriptionLocalized, undefined);
    assert.equal(option.choices[0].nameLocalized, "Langsam");
    assert.equal(option.choices[0].nameLocalizations, undefined);
    assert.ok(
      german.some(
        ({ nameLocalized }: LocalizableText) => nameLocalized === "Über Person",
      ),
    );

    for (const query of ["", "?locale=fr", "?locale=nope"]) {
      const plain = find(await list(query));
      assert.equal(plain.nameLocalized, undefined);
      assert.equal(plain.nameLocalizations, undefined);
    }

    const inSettings = await server.request(
      "GET",
      `/spaces/${SPACE_ID}/bots/${botId}/commands?locale=de`,
      { token: ownerToken },
    );
    assert.equal(find(inSettings.body.commands).nameLocalized, "spielen");

    const again = await register([{ name: "play", description: "Play" }]);
    assert.deepEqual(again.body[0].nameLocalizations, {});
  });

  test("translations follow the rules, and big lists fit", async () => {
    const plain = { name: "stop", description: "Stop" };
    for (const refused of [
      [{ ...plain, nameLocalizations: { de: "Stopp Jetzt" } }],
      [{ ...plain, nameLocalizations: { xx: "stopp" } }],
      [{ ...plain, descriptionLocalizations: { de: "" } }],
      [play, { ...plain, nameLocalizations: { de: "spielen" } }],
      [{ ...plain, name: "spielen" }, play],
    ])
      assert.equal((await register(refused)).status, 400);

    const everyLanguage = (text: string) =>
      Object.fromEntries(COMMAND_LOCALES.map((locale) => [locale, text]));
    const many = Array.from({ length: 100 }, (_command, index) => ({
      name: `command${index}`,
      nameLocalizations: everyLanguage(`translated${index}`),
      description: "x".repeat(100),
      descriptionLocalizations: everyLanguage("x".repeat(100)),
    }));
    assert.ok(JSON.stringify(many).length > 200_000);
    assert.equal((await register(many)).status, 200);
  });
});
