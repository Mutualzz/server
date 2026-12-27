import { permissionFlags } from "@mutualzz/bitfield";
import { GatewayOpcodes } from "@mutualzz/types";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { identify, isEvent } from "./gatewayClient.ts";
import {
  seed,
  SPACE_ID,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

const BRIDGE_ID = "3000";
const BASE = `/spaces/${SPACE_ID}/bridge`;
const {
  ViewChannel,
  ManageRoles,
  ManageSpace,
  ManageMinecraftBridge,
  KickMinecraftPlayers,
  BanMinecraftPlayers,
  ManageMinecraftInventories,
} = permissionFlags;

const ROLES = {
  manager: { userId: "10", roleId: "1010", allow: ManageMinecraftBridge },
  kicker: { userId: "11", roleId: "1011", allow: KickMinecraftPlayers },
  banner: { userId: "12", roleId: "1012", allow: BanMinecraftPlayers },
  keeper: { userId: "13", roleId: "1013", allow: ManageMinecraftInventories },
  spaceManager: {
    userId: "14",
    roleId: "1014",
    allow: ManageSpace | ManageRoles,
  },
} as const;

type RoleName = keyof typeof ROLES;

const players = {
  owner: randomUUID(),
  member: randomUUID(),
  spaceManager: randomUUID(),
  banner: randomUUID(),
  unlinked: randomUUID(),
};

let server: TestServer;
const tokens = {} as Record<RoleName | "owner" | "member", string>;

const request = (
  username: keyof typeof tokens,
  method: string,
  path: string,
  body?: unknown,
) => server.request(method, path, { token: tokens[username], body });

const ban = (username: keyof typeof tokens, minecraftUuid: string) =>
  request(username, "POST", `${BASE}/players/${minecraftUuid}/ban`, {});

before(async () => {
  server = await startTestServer({ realtime: true });
  await seed(server);
  const { pool } = server;

  for (const [
    position,
    [username, { userId, roleId, allow }],
  ] of Object.entries(ROLES).entries()) {
    await pool.query(
      `insert into users (id, username, email, "accentColor", "defaultAvatar", "dateOfBirth", hash)
       select $1, $2, $3, "accentColor", "defaultAvatar", "dateOfBirth", hash from users where id = $4`,
      [
        userId,
        username.toLowerCase(),
        `${username}@example.com`,
        USER_IDS.owner,
      ],
    );
    await pool.query(
      `insert into roles (id, "spaceId", name, allow, flags, position)
       values ($1, $2, $3, $4, 0, $5)`,
      [roleId, SPACE_ID, username, ViewChannel | allow, position + 2],
    );
    await pool.query(
      `insert into space_members ("spaceId", "userId") values ($1, $2)`,
      [SPACE_ID, userId],
    );
    await pool.query(
      `insert into space_member_roles ("spaceId", "userId", "roleId") values ($1, $2, $3)`,
      [SPACE_ID, userId, roleId],
    );
  }

  await pool.query(
    `insert into bridges (id, "spaceId", "createdById", name) values ($1, $2, $3, 'Test bridge')`,
    [BRIDGE_ID, SPACE_ID, USER_IDS.owner],
  );
  await pool.query(
    `insert into bridge_tokens (id, "bridgeId", "tokenHash", "tokenPrefix", name)
     values (3001, $1, 'hash', 'mz_bridge_te', 'default')`,
    [BRIDGE_ID],
  );

  await pool.query(
    `insert into bridge_minecraft_servers (id, "bridgeId", "serverId", "displayName", "remoteInventoryEdit")
     values (3002, $1, 'survival', 'Survival', true)`,
    [BRIDGE_ID],
  );

  const linked = {
    owner: USER_IDS.owner,
    member: USER_IDS.member,
    spaceManager: ROLES.spaceManager.userId,
    banner: ROLES.banner.userId,
  };
  for (const [index, [name, minecraftUuid]] of Object.entries(
    players,
  ).entries()) {
    const userId = linked[name as keyof typeof linked];
    if (userId)
      await pool.query(
        `insert into minecraft_links (id, "userId", "minecraftUuid", "minecraftName") values ($1, $2, $3, $4)`,
        [4000 + index, userId, minecraftUuid, name],
      );
    await pool.query(
      `insert into minecraft_inventories (id, "bridgeId", "serverId", "minecraftUuid", "minecraftName")
       values ($1, $2, 'survival', $3, $4)`,
      [5000 + index, BRIDGE_ID, minecraftUuid, name],
    );
  }

  for (const username of [...Object.keys(ROLES), "owner", "member"])
    tokens[username as keyof typeof tokens] = (
      await server.login(username.toLowerCase())
    ).body.token;
});

after(async () => {
  await server?.stop();
});

describe("Minecraft bridge permissions", () => {
  test("only bridge managers receive tokens and can change the bridge", async () => {
    for (const username of ["manager", "spaceManager", "owner"] as const) {
      const detail = await request(username, "GET", BASE);
      assert.equal(detail.status, 200, username);
      assert.equal(detail.body.role, "admin", username);
      assert.equal(detail.body.tokens.length, 1, username);
    }

    const bannerDetail = await request("banner", "GET", BASE);
    assert.equal(bannerDetail.status, 200);
    assert.equal(bannerDetail.body.role, "member");
    assert.deepEqual(bannerDetail.body.tokens, []);

    for (const username of ["kicker", "keeper", "member"] as const)
      assert.equal((await request(username, "GET", BASE)).status, 403);

    for (const username of ["kicker", "banner", "keeper", "member"] as const)
      assert.equal(
        (await request(username, "PATCH", BASE, { name: "Taken" })).status,
        403,
        username,
      );
    assert.equal(
      (await request("manager", "PATCH", BASE, { name: "Renamed" })).status,
      200,
    );
  });

  test("kicking and banning are separate", async () => {
    const kick = (username: keyof typeof tokens) =>
      request(username, "POST", `${BASE}/players/${players.unlinked}/kick`, {});
    assert.equal((await kick("kicker")).status, 404);
    assert.equal((await kick("spaceManager")).status, 404);
    for (const username of ["manager", "banner", "keeper", "member"] as const)
      assert.equal((await kick(username)).status, 403, username);

    for (const username of ["manager", "kicker", "keeper", "member"] as const)
      assert.equal((await ban(username, players.unlinked)).status, 403);
    assert.equal((await ban("banner", players.unlinked)).status, 200);

    const bans = await request("banner", "GET", `${BASE}/bans`);
    assert.equal(bans.body.bans.length, 1);
    assert.equal((await request("kicker", "GET", `${BASE}/bans`)).status, 403);
  });

  test("linked players with an equal or higher role are protected", async () => {
    assert.equal((await ban("banner", players.owner)).status, 403);
    assert.equal((await ban("spaceManager", players.owner)).status, 403);
    assert.equal((await ban("banner", players.spaceManager)).status, 403);
    assert.equal((await ban("banner", players.member)).status, 200);
    assert.equal((await ban("spaceManager", players.banner)).status, 200);
    assert.equal((await ban("owner", players.spaceManager)).status, 200);
  });

  test("inventories need their own permission", async () => {
    const path = `${BASE}/inventories/${players.member}`;
    assert.equal((await request("keeper", "GET", path)).status, 200);
    for (const username of ["manager", "kicker", "banner", "member"] as const)
      assert.equal((await request(username, "GET", path)).status, 403);

    const list = `${BASE}/inventories`;
    assert.equal((await request("banner", "GET", list)).status, 200);
    assert.equal((await request("kicker", "GET", list)).status, 403);
  });

  test("inventory edits need the permission and a higher role", async () => {
    const edit = async (
      username: keyof typeof tokens,
      minecraftUuid: string,
    ) => {
      const { connection } = await identify(
        server.gatewayUrl,
        tokens[username],
      );
      try {
        connection.send(GatewayOpcodes.InventoryEdit, {
          nonce: randomUUID(),
          bridgeId: BRIDGE_ID,
          minecraftUuid,
          serverId: "survival",
          op: {
            kind: "give",
            container: "inventory",
            slot: 0,
            type: "minecraft:stone",
            amount: 1,
          },
        });
        const ack = await connection.waitFor(
          isEvent("BRIDGE_INVENTORY_EDIT_ACK"),
        );
        return ack.d;
      } finally {
        await connection.close();
      }
    };

    const refused = await edit("kicker", players.member);
    assert.equal(refused.message, "Missing permissions");
    const outranked = await edit("keeper", players.owner);
    assert.equal(outranked.message, "Role hierarchy prevents this action");
    assert.equal((await edit("keeper", players.member)).ok, true);
    assert.equal((await edit("spaceManager", players.spaceManager)).ok, true);
  });

  test("Manage Space can grant the Minecraft permissions", async () => {
    const grant = (allow: bigint) =>
      request(
        "spaceManager",
        "PATCH",
        `/spaces/${SPACE_ID}/roles/${ROLES.kicker.roleId}`,
        { allow: allow.toString() },
      );
    assert.equal(
      (await grant(ViewChannel | KickMinecraftPlayers | BanMinecraftPlayers))
        .status,
      200,
    );
    assert.equal(
      (await grant(ViewChannel | permissionFlags.Administrator)).status,
      403,
    );
  });
});
