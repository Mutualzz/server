import { Logger } from "@mutualzz/logger";
import { getClientIp, redis } from "@mutualzz/util";
import { minecraftSetupData } from "@mutualzz/validators";
import type { IncomingMessage } from "http";
import type { WebSocket } from "ws";
import {
  checkGameSetupCode,
  claimAppSetupCode,
  createGameSetupCode,
  discardSetupCode,
  issueSetupToken,
  SETUP_CODE_TTL_SECONDS,
} from "../setupCodes";
import { sendToSocket } from "../SessionRegistry";
import type { MinecraftPayload } from "../types";
import { closeWithError, parseData } from "./shared";

const logger = new Logger({ tag: "MinecraftSetup" });

const MAX_FAILED_CODES_PER_SOCKET = 5;
const MAX_FAILED_CODES_PER_ADDRESS = 20;
const FAILED_CODES_WINDOW_SECONDS = 10 * 60;

export interface SetupState {
  address: string;
  failedCodes: number;
  gameCode: string | null;
  serverId: string | null;
  finished: boolean;
}

export const createSetupState = (request: IncomingMessage): SetupState => ({
  address: getClientIp(request) ?? "unknown",
  failedCodes: 0,
  gameCode: null,
  serverId: null,
  finished: false,
});

const failedCodesKey = (address: string) =>
  `minecraft:setupFailures:${address}`;

const sendResult = (
  socket: WebSocket,
  result:
    | { ok: true; token: string; serverId: string; bridgeName: string }
    | { ok: false; message: string },
) => sendToSocket(socket, { op: "setup_result", d: result });

const recordFailedCode = async (socket: WebSocket, state: SetupState) => {
  state.failedCodes += 1;
  const key = failedCodesKey(state.address);
  const failures = await redis.incr(key);
  if (failures === 1) await redis.expire(key, FAILED_CODES_WINDOW_SECONDS);

  if (
    state.failedCodes >= MAX_FAILED_CODES_PER_SOCKET ||
    failures >= MAX_FAILED_CODES_PER_ADDRESS
  ) {
    closeWithError(
      socket,
      "too_many_attempts",
      "Too many invalid setup codes, try again later",
      4029,
    );
    return;
  }
  sendResult(socket, { ok: false, message: "Invalid or expired code" });
};

const finishWithToken = async (
  socket: WebSocket,
  state: SetupState,
  bridgeId: string,
  serverId: string,
) => {
  const issued = await issueSetupToken(bridgeId, serverId);
  if (!issued) {
    sendResult(socket, { ok: false, message: "The bridge is archived" });
    return;
  }
  state.finished = true;
  sendResult(socket, {
    ok: true,
    token: issued.token,
    serverId,
    bridgeName: issued.bridgeName,
  });
  logger.info(`Plugin set up bridge=${bridgeId} server=${serverId}`);
};

export const handleSetup = async (
  socket: WebSocket,
  state: SetupState,
  payload: MinecraftPayload,
) => {
  if (state.finished) return;

  const setup = parseData(socket, payload, minecraftSetupData);
  if (!setup) return;

  if (setup.code) {
    const failures = Number(
      (await redis.get(failedCodesKey(state.address))) ?? 0,
    );
    if (failures >= MAX_FAILED_CODES_PER_ADDRESS) {
      closeWithError(
        socket,
        "too_many_attempts",
        "Too many invalid setup codes, try again later",
        4029,
      );
      return;
    }

    const bridgeId = await claimAppSetupCode(setup.code);
    if (!bridgeId) {
      await recordFailedCode(socket, state);
      return;
    }
    await finishWithToken(socket, state, bridgeId, setup.serverId);
    return;
  }

  if (state.gameCode) await discardSetupCode(state.gameCode);
  state.gameCode = await createGameSetupCode(setup.serverId);
  state.serverId = setup.serverId;
  sendToSocket(socket, {
    op: "setup_code",
    d: { code: state.gameCode, expiresIn: SETUP_CODE_TTL_SECONDS },
  });
};

export const handleSetupPoll = async (socket: WebSocket, state: SetupState) => {
  if (state.finished || !state.gameCode || !state.serverId) return;

  const check = await checkGameSetupCode(state.gameCode);
  if (check.status === "pending") return;

  state.gameCode = null;
  if (check.status === "expired") {
    sendResult(socket, { ok: false, message: "The setup code expired" });
    return;
  }
  await finishWithToken(socket, state, check.bridgeId, state.serverId);
};

export const discardSetupState = async (state: SetupState) => {
  if (state.gameCode) await discardSetupCode(state.gameCode);
};
