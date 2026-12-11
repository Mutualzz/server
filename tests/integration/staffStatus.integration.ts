import { userFlags } from "@mutualzz/bitfield";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import {
  MONITOR_ADMIN_TOKEN,
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";

interface MonitorCall {
  method: string;
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}

let server: TestServer;
let monitor: http.Server;
const monitorCalls: MonitorCall[] = [];
const tokens = {} as Record<"developer" | "staff" | "member", string>;

before(async () => {
  monitor = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    monitorCalls.push({
      method: req.method ?? "",
      path: req.url ?? "",
      authorization: req.headers.authorization,
      body: raw ? JSON.parse(raw) : null,
    });

    if (req.url === "/api/incidents/404/updates") {
      res.writeHead(404, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    if (req.method === "DELETE" && req.url?.startsWith("/api/incidents/")) {
      res.writeHead(204).end();
      return;
    }
    res
      .writeHead(req.method === "POST" ? 201 : 200, {
        "Content-Type": "application/json",
      })
      .end(JSON.stringify({ id: 7, ended: 1 }));
  });
  await new Promise<void>((resolve) => monitor.listen(0, "127.0.0.1", resolve));
  const { port } = monitor.address() as AddressInfo;

  server = await startTestServer({
    monitorApiUrl: `http://127.0.0.1:${port}`,
  });
  await seed(server);
  await server.pool.query(`update users set flags = $1 where id = $2`, [
    userFlags.Developer,
    USER_IDS.owner,
  ]);
  await server.pool.query(`update users set flags = $1 where id = $2`, [
    userFlags.Staff,
    USER_IDS.admin,
  ]);
  tokens.developer = (await server.login("owner")).body.token;
  tokens.staff = (await server.login("admin")).body.token;
  tokens.member = (await server.login("member")).body.token;
});

after(async () => {
  await server?.stop();
  monitor?.close();
});

describe("staff status routes", () => {
  test("only developers can change the status page", async () => {
    for (const token of [tokens.staff, tokens.member]) {
      const response = await server.request(
        "POST",
        "/staff/status/maintenance",
        {
          token,
          body: { minutes: 10 },
        },
      );
      assert.equal(response.status, 403);
    }
    assert.equal(monitorCalls.length, 0);
  });

  test("maintenance goes to the monitor with the server's token", async () => {
    const started = await server.request("POST", "/staff/status/maintenance", {
      token: tokens.developer,
      body: { minutes: 15, reason: "Server deploy" },
    });
    assert.equal(started.status, 201);
    const call = monitorCalls.at(-1)!;
    assert.equal(call.method, "POST");
    assert.equal(call.path, "/api/maintenance");
    assert.equal(call.authorization, `Bearer ${MONITOR_ADMIN_TOKEN}`);
    assert.deepEqual(call.body, { minutes: 15, reason: "Server deploy" });

    const ended = await server.request("DELETE", "/staff/status/maintenance", {
      token: tokens.developer,
    });
    assert.equal(ended.status, 200);
    assert.equal(monitorCalls.at(-1)!.method, "DELETE");
  });

  test("bad input is refused before reaching the monitor", async () => {
    const callsBefore = monitorCalls.length;
    const response = await server.request("POST", "/staff/status/incidents", {
      token: tokens.developer,
      body: { title: "", impact: "huge", status: "investigating", body: "x" },
    });
    assert.equal(response.status, 400);
    assert.equal(monitorCalls.length, callsBefore);
  });

  test("incidents carry the author and are logged as staff actions", async () => {
    const created = await server.request("POST", "/staff/status/incidents", {
      token: tokens.developer,
      body: {
        title: "Slow messages",
        impact: "minor",
        status: "investigating",
        body: "Looking into it.",
        monitorIds: ["api"],
      },
    });
    assert.equal(created.status, 201);
    assert.equal(monitorCalls.at(-1)!.body?.authorId, USER_IDS.owner);

    const updated = await server.request(
      "POST",
      "/staff/status/incidents/7/updates",
      {
        token: tokens.developer,
        body: { status: "resolved", body: "Fixed." },
      },
    );
    assert.equal(updated.status, 201);
    assert.equal(monitorCalls.at(-1)!.path, "/api/incidents/7/updates");

    const missing = await server.request(
      "POST",
      "/staff/status/incidents/404/updates",
      {
        token: tokens.developer,
        body: { status: "monitoring", body: "?" },
      },
    );
    assert.equal(missing.status, 404);

    const deleted = await server.request(
      "DELETE",
      "/staff/status/incidents/7",
      { token: tokens.developer },
    );
    assert.equal(deleted.status, 204);

    const { rows } = await server.pool.query(
      `select action from staff_actions where "actorId" = $1 order by id`,
      [USER_IDS.owner],
    );
    assert.deepEqual(
      rows.map((row: { action: string }) => row.action),
      [
        "status.maintenance_start",
        "status.maintenance_end",
        "status.incident_create",
        "status.incident_update",
        "status.incident_delete",
      ],
    );
  });
});
