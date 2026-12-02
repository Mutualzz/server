import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { linkPreviewFetch } from "../src/util/LinkPreviewProxy.ts";

let server: Server;
let requests = 0;

before(async () => {
  server = createServer((_request, response) => {
    requests += 1;
    response.end("internal");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

after(() => server.close());

describe("link preview fetch", () => {
  test("refuses a name that resolves to a private address", async () => {
    const { port } = server.address() as AddressInfo;
    await assert.rejects(linkPreviewFetch(`http://localhost:${port}/`));
    assert.equal(requests, 0);
  });
});
