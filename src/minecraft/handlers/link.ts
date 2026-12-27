import {
  db,
  minecraftLinkCodesTable,
  minecraftLinksTable,
} from "@mutualzz/database";
import { redis, Snowflake } from "@mutualzz/util";
import { minecraftLinkData } from "@mutualzz/validators";
import { and, eq, isNull } from "drizzle-orm";
import { publishBridgeEvent } from "../BridgeBus";
import { ensureMember, userCanAccessBridgeById } from "../BridgeMembers";
import { emitMinecraftLinkUpdate } from "../linkEvents";
import { sendToSocket, type MinecraftSession } from "../SessionRegistry";
import { generateLinkCode } from "../tokens";
import type { MinecraftPayload } from "../types";
import { findLinkByUuid, isPlayerOnSession, parseData } from "./shared";

const MAX_FAILED_LINK_CODES = 20;
const FAILED_LINK_CODES_WINDOW_SECONDS = 10 * 60;

const failedLinkCodesKey = (bridgeId: string) =>
  `minecraft:linkFailures:${bridgeId}`;

const recordFailedLinkCode = async (bridgeId: string) => {
  const key = failedLinkCodesKey(bridgeId);
  const failures = await redis.incr(key);
  if (failures === 1) await redis.expire(key, FAILED_LINK_CODES_WINDOW_SECONDS);
};

export const handleLink = async (
  session: MinecraftSession,
  payload: MinecraftPayload,
) => {
  const link = parseData(session.socket, payload, minecraftLinkData);
  if (!link) return;

  const { uuid, name } = link;
  const code = link.code || null;

  const fail = (message: string) =>
    sendToSocket(session.socket, {
      op: "dispatch",
      t: "LINK_RESULT",
      d: { ok: false, message },
    });

  if (!isPlayerOnSession(session, uuid)) {
    fail("You need to be online on this server");
    return;
  }

  const existing = await findLinkByUuid(uuid);
  const sendAlreadyLinked = (userId: bigint, minecraftName: string) =>
    sendToSocket(session.socket, {
      op: "dispatch",
      t: "LINK_RESULT",
      d: {
        ok: true,
        alreadyLinked: true,
        userId: userId.toString(),
        minecraftUuid: uuid,
        minecraftName,
        message: "This Minecraft account is already linked to Mutualzz",
      },
    });

  if (existing && !code) {
    sendAlreadyLinked(existing.userId, existing.minecraftName);
    return;
  }

  if (code) {
    const failures = Number(
      (await redis.get(failedLinkCodesKey(session.bridgeId))) ?? 0,
    );
    if (failures >= MAX_FAILED_LINK_CODES) {
      fail("Too many invalid codes, try again later");
      return;
    }

    const row = await db.query.minecraftLinkCodesTable.findFirst({
      where: eq(minecraftLinkCodesTable.code, code),
    });

    if (existing && row?.userId === existing.userId) {
      sendAlreadyLinked(existing.userId, existing.minecraftName);
      return;
    }

    if (
      !row ||
      row.usedAt ||
      row.expiresAt.getTime() < Date.now() ||
      !row.userId ||
      !(await userCanAccessBridgeById(row.userId, session.bridgeId))
    ) {
      await recordFailedLinkCode(session.bridgeId);
      fail("Invalid or expired code");
      return;
    }

    if (existing) {
      fail(
        "This Minecraft account is linked to another Mutualzz user. Unlink it there first.",
      );
      return;
    }

    const userLink = await db.query.minecraftLinksTable.findFirst({
      columns: { id: true },
      where: eq(minecraftLinksTable.userId, row.userId),
    });
    if (userLink) {
      fail("That Mutualzz account is already linked");
      return;
    }

    const claimed = await db
      .update(minecraftLinkCodesTable)
      .set({
        usedAt: new Date(),
        minecraftUuid: uuid,
        minecraftName: name,
      })
      .where(
        and(
          eq(minecraftLinkCodesTable.id, row.id),
          isNull(minecraftLinkCodesTable.usedAt),
        ),
      )
      .returning({ id: minecraftLinkCodesTable.id });
    if (claimed.length === 0) {
      fail("Invalid or expired code");
      return;
    }

    await db.insert(minecraftLinksTable).values({
      id: BigInt(Snowflake.generate()),
      userId: row.userId,
      minecraftUuid: uuid,
      minecraftName: name,
      discordId: row.discordId,
    });

    const result = {
      ok: true,
      userId: row.userId.toString(),
      minecraftUuid: uuid,
      minecraftName: name,
    };

    emitMinecraftLinkUpdate(row.userId, {
      minecraftUuid: uuid,
      minecraftName: name,
      discordId: row.discordId,
      createdAt: new Date(),
    });

    void ensureMember(session.bridgeId, row.userId);

    await publishBridgeEvent({
      type: "LINK_RESULT",
      bridgeId: session.bridgeId,
      sourceId: session.sessionId,
      data: result,
    });

    sendToSocket(session.socket, {
      op: "dispatch",
      t: "LINK_RESULT",
      d: result,
    });
    return;
  }

  const newCode = generateLinkCode();
  await db.insert(minecraftLinkCodesTable).values({
    id: BigInt(Snowflake.generate()),
    code: newCode,
    bridgeId: BigInt(session.bridgeId),
    minecraftUuid: uuid,
    minecraftName: name,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });

  const result = {
    ok: true,
    pending: true,
    code: newCode,
    minecraftUuid: uuid,
    message: `Link code: ${newCode} — enter it in Mutualzz within 10 minutes`,
  };

  sendToSocket(session.socket, {
    op: "dispatch",
    t: "LINK_RESULT",
    d: result,
  });
};
