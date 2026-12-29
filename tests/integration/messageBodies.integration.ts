import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  OPEN_CHANNEL_ID,
  seed,
  startTestServer,
  type TestServer,
} from "./testServer.ts";

let server: TestServer;
let ownerToken: string;
let memberToken: string;

const messagesPath = `/channels/${OPEN_CHANNEL_ID}/messages`;

const sendMessage = async (content: string) => {
  const sent = await server.request("POST", messagesPath, {
    token: memberToken,
    body: { content },
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  return sent.body.id as string;
};

before(async () => {
  server = await startTestServer();
  await seed(server);
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;
});

after(() => server?.stop());

describe("message bodies", () => {
  test("a reply sent as a form keeps its mention choice", async () => {
    const repliedToId = await sendMessage("reply to this");
    for (const mentionReply of ["true", "false"]) {
      const form = new FormData();
      form.append("content", "a reply");
      form.append("repliedToId", repliedToId);
      form.append("mentionReply", mentionReply);
      const response = await fetch(`${server.restUrl}${messagesPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}` },
        body: form,
      });
      const sent = await response.json();
      assert.equal(response.status, 201, JSON.stringify(sent));
      assert.equal(sent.mentions.length, mentionReply === "true" ? 1 : 0);
    }
  });

  test("ids that aren't numbers are refused", async () => {
    const nonce = await server.request("POST", messagesPath, {
      token: ownerToken,
      body: { content: "hi", nonce: "abc" },
    });
    assert.equal(nonce.status, 400);

    const reaction = await server.request(
      "PUT",
      `${messagesPath}/${await sendMessage("react to this")}/reactions/@me`,
      { token: ownerToken, body: { emoji: { type: "expression", id: "abc" } } },
    );
    assert.equal(reaction.status, 400);
  });
});
