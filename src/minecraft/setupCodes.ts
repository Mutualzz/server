import { bridgesTable, bridgeTokensTable, db } from "@mutualzz/database";
import { redis, Snowflake } from "@mutualzz/util";
import { eq } from "drizzle-orm";
import { generateBridgeToken, generateLinkCode } from "./tokens";

export const SETUP_CODE_TTL_SECONDS = 10 * 60;

type SetupCodeRecord =
  | { kind: "app"; bridgeId: string; createdById: string }
  | {
      kind: "game";
      serverId: string;
      bridgeId?: string;
      redeemedById?: string;
    };

const setupCodeKey = (code: string) => `minecraft:setupCode:${code}`;

const readRecord = async (code: string) => {
  const raw = await redis.get(setupCodeKey(code));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SetupCodeRecord;
  } catch {
    return null;
  }
};

const storeNewCode = async (record: SetupCodeRecord) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateLinkCode();
    const stored = await redis.set(
      setupCodeKey(code),
      JSON.stringify(record),
      "EX",
      SETUP_CODE_TTL_SECONDS,
      "NX",
    );
    if (stored) return code;
  }
  throw new Error("Could not create a setup code");
};

export const createAppSetupCode = async (bridgeId: string, userId: string) => {
  const code = await storeNewCode({
    kind: "app",
    bridgeId,
    createdById: userId,
  });
  return {
    code,
    expiresAt: new Date(Date.now() + SETUP_CODE_TTL_SECONDS * 1000),
  };
};

export const createGameSetupCode = (serverId: string) =>
  storeNewCode({ kind: "game", serverId });

export type RedeemGameCodeResult =
  | { ok: true; serverId: string }
  | { ok: false; message: string };

export const redeemGameSetupCode = async (
  code: string,
  bridgeId: string,
  userId: string,
): Promise<RedeemGameCodeResult> => {
  const record = await readRecord(code);
  if (!record || record.kind !== "game" || record.bridgeId)
    return { ok: false, message: "Invalid or expired code" };

  const updated: SetupCodeRecord = {
    ...record,
    bridgeId,
    redeemedById: userId,
  };
  const stored = await redis.set(
    setupCodeKey(code),
    JSON.stringify(updated),
    "KEEPTTL",
    "XX",
  );
  if (!stored) return { ok: false, message: "Invalid or expired code" };

  return { ok: true, serverId: record.serverId };
};

export const claimAppSetupCode = async (code: string) => {
  const record = await readRecord(code);
  if (!record || record.kind !== "app") return null;
  const deleted = await redis.del(setupCodeKey(code));
  return deleted ? record.bridgeId : null;
};

export type GameCodeStatus =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "redeemed"; bridgeId: string };

export const checkGameSetupCode = async (
  code: string,
): Promise<GameCodeStatus> => {
  const record = await readRecord(code);
  if (!record || record.kind !== "game") return { status: "expired" };
  if (!record.bridgeId) return { status: "pending" };
  const deleted = await redis.del(setupCodeKey(code));
  return deleted
    ? { status: "redeemed", bridgeId: record.bridgeId }
    : { status: "expired" };
};

export const discardSetupCode = async (code: string) => {
  await redis.del(setupCodeKey(code));
};

export const setupTokenName = (serverId: string) => `setup:${serverId}`;

export const issueSetupToken = async (bridgeId: string, serverId: string) => {
  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, BigInt(bridgeId)),
  });
  if (!bridge || bridge.status !== 0) return null;

  const token = generateBridgeToken();
  await db.insert(bridgeTokensTable).values({
    id: BigInt(Snowflake.generate()),
    bridgeId: bridge.id,
    tokenHash: token.tokenHash,
    tokenPrefix: token.tokenPrefix,
    name: setupTokenName(serverId),
  });

  return { token: token.plaintext, bridgeName: bridge.name };
};
