import { permissionFlags } from "@mutualzz/bitfield";
import { GatewayOpcodes, VoiceOpcodes } from "@mutualzz/types";
import assert from "node:assert/strict";
import { once } from "node:events";
import { after, afterEach, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import {
  type GatewayConnection,
  type GatewayMessage,
  identify,
  isEvent,
} from "./gatewayClient.ts";
import {
  SPACE_ID,
  seed,
  startTestServer,
  type TestServer,
  USER_IDS,
} from "./testServer.ts";
import {
  connectVoiceMedia,
  type VoiceMediaConnection,
} from "./voiceMediaClient.ts";

const OPEN_VOICE_ID = "3000";
const LOCKED_VOICE_ID = "3001";
const MUTED_USER = "admin";

let server: TestServer;
const tokens = {} as Record<keyof typeof USER_IDS, string>;
const gateways = {} as Record<"member" | "admin" | "owner", GatewayConnection>;
const voiceSockets: VoiceConnection[] = [];
const mediaClients: VoiceMediaConnection[] = [];

const seedVoiceChannels = async () => {
  const { Connect, Speak, ViewChannel } = permissionFlags;
  await server.pool.query(
    `insert into channels (id, type, "spaceId", position, name)
     values ($1, 1, $3, 2, 'voice'), ($2, 1, $3, 3, 'locked voice')`,
    [OPEN_VOICE_ID, LOCKED_VOICE_ID, SPACE_ID],
  );
  await server.pool.query(
    `insert into channel_role_overwrites ("channelId", "spaceId", "roleId", allow, deny)
     values ($1, $3, $3, $4, 0), ($2, $3, $3, 0, $5)`,
    [
      OPEN_VOICE_ID,
      LOCKED_VOICE_ID,
      SPACE_ID,
      ViewChannel | Connect | Speak,
      Connect,
    ],
  );
  await server.pool.query(
    `insert into voice_moderation ("spaceId", "userId", "spaceMute", "spaceDeaf")
     values ($1, $2, true, false)`,
    [SPACE_ID, USER_IDS[MUTED_USER]],
  );
};

const isVoiceState =
  (userId: string, check: (state: any) => boolean = () => true) =>
  (message: GatewayMessage) =>
    isEvent("VOICE_STATE_UPDATE")(message) &&
    String(message.d?.userId) === userId &&
    check(message.d);

const joinVoice = async (
  username: keyof typeof gateways,
  channelId: string | null,
) => {
  gateways[username].unread.length = 0;
  gateways[username].send(GatewayOpcodes.VoiceStateUpdate, {
    spaceId: SPACE_ID,
    channelId,
    client: "desktop",
  });
};

const joinAndGetToken = async (username: keyof typeof gateways) => {
  await joinVoice(username, OPEN_VOICE_ID);
  const update = await gateways[username].waitFor(
    isEvent("VOICE_SERVER_UPDATE"),
  );
  return update.d.voiceToken as string;
};

const leaveVoice = async (username: keyof typeof gateways) => {
  await joinVoice(username, null);
  await gateways[username].waitFor(
    isVoiceState(USER_IDS[username], (state) => state.channelId == null),
  );
};

interface VoiceReply {
  id: string;
  ok: boolean;
  data?: any;
  error?: { code: string; message: string };
}

interface VoiceConnection {
  closed: Promise<number>;
  request: (op: number, data?: unknown) => Promise<VoiceReply>;
  authenticate: (token: string) => Promise<VoiceReply>;
  close: () => Promise<void>;
}

const connectVoice = async (): Promise<VoiceConnection> => {
  const socket = new WebSocket(server.voiceUrl);
  const replies = new Map<string, (reply: VoiceReply) => void>();
  let nextId = 0;

  const closed = once(socket, "close").then(([code]) => code as number);

  socket.on("message", (data) => {
    const reply = JSON.parse(String(data)) as VoiceReply;
    replies.get(reply.id)?.(reply);
    replies.delete(reply.id);
  });

  await once(socket, "open");

  const request = (op: number, data?: unknown) =>
    new Promise<VoiceReply>((resolve, reject) => {
      const id = String(++nextId);
      const timer = setTimeout(
        () => reject(new Error(`No reply to voice opcode ${op}`)),
        10_000,
      );
      replies.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      socket.send(JSON.stringify({ id, op, data }));
    });

  const connection: VoiceConnection = {
    closed,
    request,
    authenticate: (token: string) =>
      request(VoiceOpcodes.VoiceAuthenticate, { token }),
    close: async () => {
      if (socket.readyState === socket.CLOSED) return;
      socket.close(1000);
      await closed;
    },
  };
  voiceSockets.push(connection);
  return connection;
};

const closedWithin = (connection: VoiceConnection, timeoutMs = 10_000) =>
  Promise.race([
    connection.closed,
    new Promise<number>((resolve) => setTimeout(() => resolve(-1), timeoutMs)),
  ]);

before(async () => {
  server = await startTestServer({ voice: true });
  await seed(server);
  await seedVoiceChannels();
  for (const username of Object.keys(USER_IDS) as (keyof typeof USER_IDS)[])
    tokens[username] = (await server.login(username)).body.token;
  for (const username of ["member", "admin", "owner"] as const)
    gateways[username] = (
      await identify(server.gatewayUrl, tokens[username])
    ).connection;
});

after(async () => {
  await Promise.all(mediaClients.map((client) => client.close()));
  await Promise.all(voiceSockets.map((connection) => connection.close()));
  await Promise.all(
    Object.values(gateways).map((connection) => connection.close()),
  );
  await server?.stop();
});

describe("joining voice over the gateway", () => {
  test("other members see you join and leave", async () => {
    await joinVoice("member", OPEN_VOICE_ID);
    await gateways.owner.waitFor(
      isVoiceState(
        USER_IDS.member,
        (state) => String(state.channelId) === OPEN_VOICE_ID,
      ),
    );

    await joinVoice("member", null);
    await gateways.owner.waitFor(
      isVoiceState(USER_IDS.member, (state) => state.channelId == null),
    );
  });

  test("leaving voice records the session for Space Insights", async () => {
    await joinVoice("member", OPEN_VOICE_ID);
    await gateways.owner.waitFor(
      isVoiceState(
        USER_IDS.member,
        (state) => String(state.channelId) === OPEN_VOICE_ID,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await leaveVoice("member");

    let sessions: { channelId: string }[] = [];
    for (let attempt = 0; attempt < 50 && sessions.length === 0; attempt++) {
      const { rows } = await server.pool.query(
        `select "channelId" from space_voice_sessions
         where "spaceId" = $1 and "userId" = $2
         and "endedAt" - "startedAt" >= interval '1 second'`,
        [SPACE_ID, USER_IDS.member],
      );
      sessions = rows.map((row) => ({ channelId: String(row.channelId) }));
      if (sessions.length === 0)
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(sessions.some((session) => session.channelId === OPEN_VOICE_ID));
  });

  test("a channel you can't connect to is refused", async () => {
    await joinVoice("member", LOCKED_VOICE_ID);
    const refused = await gateways.member.waitFor(
      isVoiceState(USER_IDS.member, (state) => state.channelId == null),
    );
    assert.equal(refused.d.channelId, null);
    assert.ok(
      !gateways.member.unread.some(isEvent("VOICE_SERVER_UPDATE")),
      "a refused join still got a voice token",
    );
  });

  test("a server mute stays when you leave and join again", async () => {
    await joinVoice(MUTED_USER, OPEN_VOICE_ID);
    const first = await gateways[MUTED_USER].waitFor(
      isVoiceState(
        USER_IDS[MUTED_USER],
        (state) => String(state.channelId) === OPEN_VOICE_ID,
      ),
    );
    assert.equal(first.d.spaceMute, true);

    await leaveVoice(MUTED_USER);
    await joinVoice(MUTED_USER, OPEN_VOICE_ID);
    const second = await gateways[MUTED_USER].waitFor(
      isVoiceState(
        USER_IDS[MUTED_USER],
        (state) => String(state.channelId) === OPEN_VOICE_ID,
      ),
    );
    assert.equal(second.d.spaceMute, true);
    await leaveVoice(MUTED_USER);
  });
});

describe("the voice server", () => {
  test("a valid token gets the media settings", async () => {
    const voiceToken = await joinAndGetToken("member");
    const voice = await connectVoice();
    const reply = await voice.authenticate(voiceToken);

    assert.equal(reply.ok, true);
    assert.ok(
      reply.data.rtpCapabilities.codecs.some(
        (codec: { mimeType: string }) => codec.mimeType === "audio/opus",
      ),
    );
    await voice.close();
    await leaveVoice("member");
  });

  test("a missing or forged token is closed", async () => {
    const withoutToken = await connectVoice();
    assert.equal(await closedWithin(withoutToken), 4001);

    const voiceToken = await joinAndGetToken("member");
    const parts = voiceToken.split(".");
    parts[0] = Buffer.from(USER_IDS.owner).toString("base64url");
    const forged = await connectVoice();
    forged.authenticate(parts.join(".")).catch(() => undefined);
    assert.equal(await closedWithin(forged), 4001);
    await leaveVoice("member");
  });

  test("an old token stops working after joining again", async () => {
    const oldToken = await joinAndGetToken("member");
    await leaveVoice("member");
    await joinAndGetToken("member");

    const voice = await connectVoice();
    voice.authenticate(oldToken).catch(() => undefined);
    assert.equal(await closedWithin(voice), 4001);
    await leaveVoice("member");
  });

  test("connecting again replaces the first connection", async () => {
    const voiceToken = await joinAndGetToken("member");
    const first = await connectVoice();
    assert.equal((await first.authenticate(voiceToken)).ok, true);

    const second = await connectVoice();
    assert.equal((await second.authenticate(voiceToken)).ok, true);

    assert.equal(await closedWithin(first), 4000);
    await second.close();
    await leaveVoice("member");
  });

  test("transports work and a bad request gets an error, not a crash", async () => {
    const voiceToken = await joinAndGetToken("member");
    const voice = await connectVoice();
    const { data } = await voice.authenticate(voiceToken);

    await voice.request(VoiceOpcodes.VoiceSetRTPCapabilities, {
      rtpCapabilities: data.rtpCapabilities,
    });
    const transport = await voice.request(VoiceOpcodes.VoiceCreateTransport, {
      direction: "receive",
    });
    assert.equal(transport.ok, true);
    assert.ok(transport.data.transportOptions.id);
    assert.ok(transport.data.transportOptions.iceParameters);
    assert.ok(transport.data.transportOptions.dtlsParameters);

    const consume = await voice.request(VoiceOpcodes.VoiceConsume, {
      producerId: "00000000-0000-4000-8000-000000000000",
    });
    assert.equal(consume.ok, false);
    assert.ok(consume.error?.code);

    const again = await voice.request(VoiceOpcodes.VoiceGetRTPCapabilities);
    assert.equal(again.ok, true);
    await voice.close();
    await leaveVoice("member");
  });
});

const MEDIA_WAIT_MS = 10_000;
const QUIET_MS = 3_000;

const joinWithMedia = async (username: keyof typeof gateways) => {
  const client = await connectVoiceMedia(
    server.voiceUrl,
    await joinAndGetToken(username),
  );
  mediaClients.push(client);
  return client;
};

const waitUntil = async (check: () => boolean, timeoutMs = MEDIA_WAIT_MS) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
};

const isNewProducer =
  (producerId: string) => (event: { op?: string; data?: any }) =>
    event.op === "VOICE_NEW_PRODUCER" && event.data?.producerId === producerId;

const endMedia = async (...usernames: (keyof typeof gateways)[]) => {
  await Promise.all(mediaClients.splice(0).map((client) => client.close()));
  for (const username of usernames) await leaveVoice(username);
};

describe("voice media", () => {
  afterEach(async () => {
    await Promise.all(mediaClients.splice(0).map((client) => client.close()));
    for (const username of ["owner", "member", MUTED_USER] as const) {
      gateways[username].unread.length = 0;
      gateways[username].send(GatewayOpcodes.VoiceStateUpdate, {
        spaceId: SPACE_ID,
        channelId: null,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  });

  test("audio from one person reaches another", async () => {
    const listener = await joinWithMedia("owner");
    const speaker = await joinWithMedia("member");

    const producerId = await speaker.produceAudio();
    await listener.waitForEvent(isNewProducer(producerId));
    const stream = await listener.receive(producerId);

    assert.ok(
      await waitUntil(() => stream.loudAudioFrames() > 10),
      "no audio arrived",
    );
    await endMedia("owner", "member");
  });

  test("a server-muted person's audio doesn't reach others", async () => {
    const listener = await joinWithMedia("owner");
    const speaker = await joinWithMedia(MUTED_USER);

    const producerId = await speaker.produceAudio();
    await listener.waitForEvent(isNewProducer(producerId));
    const stream = await listener.receive(producerId);

    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    assert.equal(stream.loudAudioFrames(), 0);
    await endMedia("owner", MUTED_USER);
  });

  test("leaving stops the stream for others", async () => {
    const listener = await joinWithMedia("owner");
    const speaker = await joinWithMedia("member");

    const producerId = await speaker.produceAudio();
    await listener.waitForEvent(isNewProducer(producerId));
    await listener.receive(producerId);

    await leaveVoice("member");
    await listener.waitForEvent(
      (event) =>
        event.op === "VOICE_PRODUCER_CLOSED" &&
        event.data?.producerId === producerId,
    );
    await endMedia("owner");
  });

  test("camera video reaches others", async () => {
    const viewer = await joinWithMedia("owner");
    const camera = await joinWithMedia("member");

    const producerId = await camera.produceCamera();
    await viewer.waitForEvent(isNewProducer(producerId));
    const stream = await viewer.receive(producerId);

    assert.ok(
      await waitUntil(() => stream.videoFrames() > 5),
      "no video arrived",
    );
    await endMedia("owner", "member");
  });
});
