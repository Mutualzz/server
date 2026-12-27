import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { memberFlags, permissionFlags } from "@mutualzz/bitfield";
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
const tokens = {} as Record<
  "owner" | "admin" | "member" | "outsider" | "leaver",
  string
>;

const SECOND_CHANNEL_ID = "2100";
const THIRD_CHANNEL_ID = "2101";
const READ_ONLY_CHANNEL_ID = "2102";
const GAMES_CHANNEL_ID = "2103";
const CATEGORY_ID = "2104";
const CATEGORY_CHILD_ID = "2105";
const GAMER_ROLE_ID = "3000";
const MOD_ROLE_ID = "3001";

const onboardingPath = `/spaces/${SPACE_ID}/onboarding`;
const memberOnboardingPath = `/spaces/${SPACE_ID}/members/@me/onboarding`;

const getOnboarding = (username: keyof typeof tokens) =>
  server.request("GET", onboardingPath, { token: tokens[username] });

const putOnboarding = (
  username: keyof typeof tokens,
  body: Record<string, unknown>,
) => server.request("PUT", onboardingPath, { token: tokens[username], body });

const answer = (username: keyof typeof tokens, optionIds: string[]) =>
  server.request("PUT", memberOnboardingPath, {
    token: tokens[username],
    body: { optionIds },
  });

const validConfig = (
  overrides: Record<string, unknown> = {},
  optionOverrides: Record<string, unknown> = {},
) => ({
  enabled: true,
  mode: 0,
  defaultChannelIds: [OPEN_CHANNEL_ID, SECOND_CHANNEL_ID, THIRD_CHANNEL_ID],
  prompts: [
    {
      title: "What are you here for?",
      singleSelect: false,
      required: true,
      options: [
        {
          title: "Games",
          roleIds: [GAMER_ROLE_ID],
          channelIds: [GAMES_CHANNEL_ID],
          ...optionOverrides,
        },
        { title: "Chatting", channelIds: [READ_ONLY_CHANNEL_ID] },
      ],
    },
  ],
  ...overrides,
});

const memberFlagsOf = async (userId: string) => {
  const { rows } = await server.pool.query(
    `select flags from space_members where "spaceId" = $1 and "userId" = $2`,
    [SPACE_ID, userId],
  );
  return BigInt(rows[0]?.flags ?? 0);
};

const hasRole = async (userId: string, roleId: string) => {
  const { rows } = await server.pool.query(
    `select 1 from space_member_roles where "spaceId" = $1 and "userId" = $2 and "roleId" = $3`,
    [SPACE_ID, userId, roleId],
  );
  return rows.length > 0;
};

const followedChannelIds = async (userId: string) => {
  const { rows } = await server.pool.query(
    `select "channelId" from space_member_channel_follows
     where "spaceId" = $1 and "userId" = $2 and followed`,
    [SPACE_ID, userId],
  );
  return rows.map((row) => String(row.channelId)).sort();
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 0, $5, 2, 'second'), ($2, 0, $5, 3, 'third'),
            ($3, 0, $5, 4, 'announcements'), ($4, 0, $5, 5, 'games')`,
    [
      SECOND_CHANNEL_ID,
      THIRD_CHANNEL_ID,
      READ_ONLY_CHANNEL_ID,
      GAMES_CHANNEL_ID,
      SPACE_ID,
    ],
  );
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name, "parentId")
     values ($1, 2, $3, 6, 'hobbies', null), ($2, 0, $3, 7, 'art', $1)`,
    [CATEGORY_ID, CATEGORY_CHILD_ID, SPACE_ID],
  );
  await server.pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", deny)
     values ($1, $2, $2, $3)`,
    [READ_ONLY_CHANNEL_ID, SPACE_ID, permissionFlags.SendMessages],
  );
  await server.pool.query(
    `insert into roles (id, "spaceId", name, allow, flags, position)
     values ($1, $3, 'Gamer', 0, 0, 2), ($2, $3, 'Mod', $4, 0, 3)`,
    [GAMER_ROLE_ID, MOD_ROLE_ID, SPACE_ID, permissionFlags.KickMembers],
  );
  await server.pool.query(
    `insert into invites (code, type, "spaceId", "channelId", "inviterId")
     values ('onboard123', 0, $1, $2, $3)`,
    [SPACE_ID, OPEN_CHANNEL_ID, USER_IDS.owner],
  );
  for (const username of [
    "owner",
    "admin",
    "member",
    "outsider",
    "leaver",
  ] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("space onboarding", () => {
  test("spaces start without onboarding", async () => {
    const response = await getOnboarding("member");
    assert.equal(response.status, 200);
    assert.equal(response.body.enabled, false);
    assert.deepEqual(response.body.prompts, []);
    assert.deepEqual(response.body.responses, []);
  });

  test("only members can read it and only managers can change it", async () => {
    assert.equal((await getOnboarding("outsider")).status, 403);
    assert.equal((await putOnboarding("member", validConfig())).status, 403);
  });

  test("turning it on needs enough channels everyone can see and send in", async () => {
    const tooFew = await putOnboarding(
      "owner",
      validConfig({ defaultChannelIds: [OPEN_CHANNEL_ID, SECOND_CHANNEL_ID] }),
    );
    assert.equal(tooFew.status, 400);

    const readOnly = await putOnboarding(
      "owner",
      validConfig({
        defaultChannelIds: [
          OPEN_CHANNEL_ID,
          READ_ONLY_CHANNEL_ID,
          GAMES_CHANNEL_ID,
        ],
      }),
    );
    assert.equal(readOnly.status, 200);
  });

  test("default channels must be visible to everyone", async () => {
    const response = await putOnboarding(
      "owner",
      validConfig({
        defaultChannelIds: [
          OPEN_CHANNEL_ID,
          SECOND_CHANNEL_ID,
          THIRD_CHANNEL_ID,
          HIDDEN_CHANNEL_ID,
        ],
      }),
    );
    assert.equal(response.status, 400);
  });

  test("answers can't give roles with moderation permissions", async () => {
    const response = await putOnboarding(
      "owner",
      validConfig({}, { roleIds: [MOD_ROLE_ID] }),
    );
    assert.equal(response.status, 400);
  });

  test("saving keeps question and answer ids", async () => {
    const first = await putOnboarding("owner", validConfig());
    assert.equal(first.status, 200);
    const [prompt] = first.body.prompts;
    assert.equal(prompt.options.length, 2);

    const second = await putOnboarding(
      "owner",
      validConfig({
        prompts: [
          {
            ...prompt,
            title: "Why are you here?",
          },
        ],
      }),
    );
    assert.equal(second.status, 200);
    assert.equal(second.body.prompts[0].id, prompt.id);
    assert.equal(second.body.prompts[0].title, "Why are you here?");
    assert.deepEqual(
      second.body.prompts[0].options.map((option: any) => option.id),
      prompt.options.map((option: any) => option.id),
    );
  });

  test("new members start onboarding and finishing it gives roles and follows", async () => {
    const joined = await server.request("PUT", `/spaces/${SPACE_ID}/members`, {
      token: tokens.leaver,
      body: { channelId: OPEN_CHANNEL_ID, code: "onboard123" },
    });
    assert.equal(joined.status, 201);
    const flags = await memberFlagsOf(USER_IDS.leaver);
    assert.equal(
      flags & memberFlags.OnboardingStarted,
      memberFlags.OnboardingStarted,
    );

    const { body: onboarding } = await getOnboarding("leaver");
    const [games, chatting] = onboarding.prompts[0].options;

    assert.equal((await answer("leaver", [])).status, 400);
    assert.equal((await answer("leaver", ["999999"])).status, 400);

    const done = await answer("leaver", [games.id]);
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.responses, [games.id]);

    const flagsAfter = await memberFlagsOf(USER_IDS.leaver);
    assert.equal(
      flagsAfter & memberFlags.OnboardingCompleted,
      memberFlags.OnboardingCompleted,
    );
    assert.equal(
      flagsAfter & memberFlags.HideUnfollowedChannels,
      memberFlags.HideUnfollowedChannels,
    );
    assert.equal(await hasRole(USER_IDS.leaver, GAMER_ROLE_ID), true);
    assert.deepEqual(
      await followedChannelIds(USER_IDS.leaver),
      [
        OPEN_CHANNEL_ID,
        SECOND_CHANNEL_ID,
        THIRD_CHANNEL_ID,
        GAMES_CHANNEL_ID,
      ].sort(),
    );

    const changed = await answer("leaver", [chatting.id]);
    assert.equal(changed.status, 200);
    assert.equal(await hasRole(USER_IDS.leaver, GAMER_ROLE_ID), false);
    assert.ok(
      (await followedChannelIds(USER_IDS.leaver)).includes(
        READ_ONLY_CHANNEL_ID,
      ),
    );
    assert.equal((await answer("leaver", [])).status, 400);
  });

  test("existing members aren't put into onboarding and keep seeing every channel", async () => {
    const flags = await memberFlagsOf(USER_IDS.member);
    assert.equal(flags & memberFlags.OnboardingStarted, 0n);

    const { body: onboarding } = await getOnboarding("member");
    const [games] = onboarding.prompts[0].options;
    assert.equal((await answer("member", [games.id])).status, 200);
    assert.equal(
      (await memberFlagsOf(USER_IDS.member)) &
        memberFlags.HideUnfollowedChannels,
      0n,
    );
    assert.equal(await hasRole(USER_IDS.member, GAMER_ROLE_ID), true);
  });

  test("members who never answered a required question can still change other answers", async () => {
    assert.equal((await answer("admin", [])).status, 200);
  });

  test("answers can give a whole category, default channels can't", async () => {
    const asDefault = await putOnboarding(
      "owner",
      validConfig({
        defaultChannelIds: [OPEN_CHANNEL_ID, SECOND_CHANNEL_ID, CATEGORY_ID],
      }),
    );
    assert.equal(asDefault.status, 400);

    const advanced = await putOnboarding("owner", {
      enabled: true,
      mode: 1,
      defaultChannelIds: [OPEN_CHANNEL_ID, SECOND_CHANNEL_ID],
      prompts: [
        {
          title: "Hobbies?",
          singleSelect: false,
          required: false,
          options: [{ title: "Hobbies", channelIds: [CATEGORY_ID] }],
        },
      ],
    });
    assert.equal(advanced.status, 200);
    const [hobbies] = advanced.body.prompts[0].options;
    assert.deepEqual(hobbies.channelIds, [CATEGORY_ID]);

    const picked = await answer("leaver", [hobbies.id]);
    assert.equal(picked.status, 200);
    assert.ok(
      (await followedChannelIds(USER_IDS.leaver)).includes(CATEGORY_ID),
    );
  });
});
