import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { permissionFlags } from "@mutualzz/bitfield";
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
const tokens = {} as Record<"owner" | "admin" | "member" | "outsider", string>;

const RULES_CHANNEL_ID = "2200";

const guidePath = `/spaces/${SPACE_ID}/guide`;

const getGuide = (username: keyof typeof tokens) =>
  server.request("GET", guidePath, { token: tokens[username] });

const putGuide = (username: keyof typeof tokens, body: object) =>
  server.request("PUT", guidePath, { token: tokens[username], body });

const completeTodo = (username: keyof typeof tokens, todoId: string) =>
  server.request(
    "PUT",
    `/spaces/${SPACE_ID}/members/@me/guide/todos/${todoId}`,
    { token: tokens[username] },
  );

const validGuide = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  welcomeAuthorId: USER_IDS.owner,
  welcomeMessage: "Welcome [@username], glad you're here!",
  todos: [
    { title: "Read the rules", channelId: RULES_CHANNEL_ID, action: 0 },
    { title: "Say hi", channelId: OPEN_CHANNEL_ID, action: 1 },
  ],
  resources: [
    {
      title: "Rules",
      channelId: RULES_CHANNEL_ID,
      description: "Read before posting",
    },
  ],
  ...overrides,
});

const waitForCompleted = async (todoId: string) => {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { body } = await getGuide("member");
    if (body.completedTodoIds.includes(todoId)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 0, $2, 2, 'rules')`,
    [RULES_CHANNEL_ID, SPACE_ID],
  );
  await server.pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", deny)
     values ($1, $2, $2, $3)`,
    [RULES_CHANNEL_ID, SPACE_ID, permissionFlags.SendMessages],
  );
  for (const username of ["owner", "admin", "member", "outsider"] as const)
    tokens[username] = (await server.login(username)).body.token;
});

after(async () => {
  await server?.stop();
});

describe("space guide", () => {
  test("spaces start with an empty guide", async () => {
    const response = await getGuide("member");
    assert.equal(response.status, 200);
    assert.equal(response.body.enabled, false);
    assert.deepEqual(response.body.todos, []);
    assert.deepEqual(response.body.resources, []);
  });

  test("only members can read it and only managers can change it", async () => {
    assert.equal((await getGuide("outsider")).status, 403);
    assert.equal((await putGuide("member", validGuide())).status, 403);
  });

  test("channels must be public, resources read-only, chat to-dos sendable", async () => {
    const hidden = await putGuide(
      "owner",
      validGuide({
        todos: [{ title: "Hidden", channelId: HIDDEN_CHANNEL_ID, action: 0 }],
      }),
    );
    assert.equal(hidden.status, 400);

    const sendableResource = await putGuide(
      "owner",
      validGuide({
        resources: [{ title: "General", channelId: OPEN_CHANNEL_ID }],
      }),
    );
    assert.equal(sendableResource.status, 400);

    const readOnlyChat = await putGuide(
      "owner",
      validGuide({
        todos: [{ title: "Talk", channelId: RULES_CHANNEL_ID, action: 1 }],
      }),
    );
    assert.equal(readOnlyChat.status, 400);
  });

  test("turning it on needs a signed welcome message from a manager", async () => {
    assert.equal(
      (await putGuide("owner", validGuide({ welcomeMessage: "" }))).status,
      400,
    );
    assert.equal(
      (await putGuide("owner", validGuide({ welcomeAuthorId: null }))).status,
      400,
    );
    assert.equal(
      (
        await putGuide(
          "owner",
          validGuide({ welcomeAuthorId: USER_IDS.member }),
        )
      ).status,
      400,
    );
    assert.equal(
      (await putGuide("owner", validGuide({ welcomeAuthorId: USER_IDS.admin })))
        .status,
      200,
    );
  });

  test("saving keeps ids and members complete to-dos", async () => {
    const saved = await putGuide("owner", validGuide());
    assert.equal(saved.status, 200);
    const [viewTodo, chatTodo] = saved.body.todos;
    assert.equal(saved.body.resources.length, 1);

    const resaved = await putGuide(
      "owner",
      validGuide({
        todos: [
          { ...validGuide().todos[0], id: viewTodo.id },
          { ...validGuide().todos[1], id: chatTodo.id },
        ],
      }),
    );
    assert.equal(resaved.body.todos[0].id, viewTodo.id);

    assert.equal((await completeTodo("member", chatTodo.id)).status, 400);
    assert.equal((await completeTodo("member", viewTodo.id)).status, 204);
    assert.equal((await completeTodo("member", viewTodo.id)).status, 204);
    assert.equal((await completeTodo("outsider", viewTodo.id)).status, 403);

    const sent = await server.request(
      "POST",
      `/channels/${OPEN_CHANNEL_ID}/messages`,
      { token: tokens.member, body: { content: "hi everyone" } },
    );
    assert.ok(sent.status === 200 || sent.status === 201);
    assert.ok(await waitForCompleted(chatTodo.id));

    const { body } = await getGuide("member");
    assert.deepEqual(
      body.completedTodoIds.sort(),
      [viewTodo.id, chatTodo.id].sort(),
    );
    assert.deepEqual((await getGuide("owner")).body.completedTodoIds, []);
  });

  test("removing a to-do drops its progress", async () => {
    const saved = await putGuide("owner", validGuide({ todos: [] }));
    assert.equal(saved.status, 200);
    assert.deepEqual((await getGuide("member")).body.completedTodoIds, []);
  });
});
