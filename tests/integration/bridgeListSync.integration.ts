import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import { type GatewayMessage, identify, isEvent } from "./gatewayClient.ts";
import {
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const BRIDGE_ID = "3000";

let server: TestServer;
let ownerToken: string;
let memberToken: string;

const isHubState =
  (hubConnected: boolean) =>
  (message: GatewayMessage): boolean =>
    isEvent("BRIDGE_SERVERS_UPDATE")(message) &&
    message.d?.hubConnected === hubConnected;

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  await server.pool.query(
    `insert into bridges (id, "spaceId", "createdById", name) values ($1, $2, $3, 'Test bridge')`,
    [BRIDGE_ID, SPACE_ID, USER_IDS.owner],
  );
  ownerToken = (await server.login("owner")).body.token;
  memberToken = (await server.login("member")).body.token;
  const reloaded = await server.request("PATCH", `/spaces/${SPACE_ID}/bridge`, {
    token: ownerToken,
    body: { status: 0 },
  });
  assert.equal(reloaded.status, 200);
});

after(async () => {
  await server?.stop();
});

describe("Minecraft bridge list sync", () => {
  test("reading a bridge reaches only that user's sessions", async () => {
    const { connection: reader } = await identify(
      server.gatewayUrl,
      memberToken,
    );
    const { connection: owner } = await identify(server.gatewayUrl, ownerToken);
    try {
      const acked = await server.request(
        "POST",
        `/@me/bridges/${BRIDGE_ID}/ack`,
        { token: memberToken, body: { lastAckedId: "123" } },
      );
      assert.equal(acked.status, 200);

      const { d: payload } = await reader.waitFor(isEvent("BRIDGE_ACK"));
      assert.deepEqual(payload, { bridgeId: BRIDGE_ID, lastAckedId: "123" });
      await assert.rejects(owner.waitFor(isEvent("BRIDGE_ACK"), 1_000));
    } finally {
      await reader.close();
      await owner.close();
    }
  });

  test("members see a Minecraft server connect and disconnect", async () => {
    const rotated = await server.request(
      "POST",
      `/spaces/${SPACE_ID}/bridge/token`,
      { token: ownerToken, body: {} },
    );
    assert.equal(rotated.status, 200);

    const { connection } = await identify(server.gatewayUrl, memberToken);
    const minecraft = new WebSocket(server.minecraftBridgeUrl);
    try {
      await once(minecraft, "open");
      minecraft.send(
        JSON.stringify({
          op: "identify",
          d: { token: rotated.body.token, serverId: "survival" },
        }),
      );
      await connection.waitFor(isHubState(true));

      minecraft.close();
      await connection.waitFor(isHubState(false));
    } finally {
      minecraft.terminate();
      await connection.close();
    }
  });
});
