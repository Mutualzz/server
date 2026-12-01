import { bridgesTable, db } from "@mutualzz/database";
import { userCanManageBridge } from "@mutualzz/minecraft";
import { gatewayNoncePayload } from "@mutualzz/validators";
import { eq } from "drizzle-orm";
import { Send } from "../util/Send";
import { SessionRuntime } from "../util/SessionRuntime";
import type { WebSocket } from "../util/WebSocket";

export type BridgeAckEvent =
  | "BridgeSetupAck"
  | "BridgeServerRemoveAck"
  | "BridgeServerSettingsAck";

export type BridgeAckResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; message: string };

const ack = (
  socket: WebSocket,
  event: BridgeAckEvent,
  nonce: string,
  result: BridgeAckResult,
) =>
  Send(socket, {
    op: "Dispatch",
    t: event,
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
    d: { nonce, ...result },
  });

export const ackInvalidBridgeRequest = async (
  socket: WebSocket,
  event: BridgeAckEvent,
  data: unknown,
  message: string,
) => {
  const parsed = gatewayNoncePayload.safeParse(data);
  if (parsed.success)
    await ack(socket, event, parsed.data.nonce, { ok: false, message });
};

export const runAsBridgeAdmin = async (
  socket: WebSocket,
  event: BridgeAckEvent,
  nonce: string,
  bridgeId: string,
  action: (
    userId: string,
    bridge: typeof bridgesTable.$inferSelect,
  ) => Promise<BridgeAckResult>,
) => {
  const { userId } = socket;
  if (!userId) return;

  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, BigInt(bridgeId)),
  });
  if (!bridge || !(await userCanManageBridge(userId, bridge))) {
    await ack(socket, event, nonce, {
      ok: false,
      message: "Missing permissions",
    });
    return;
  }
  if (bridge.status !== 0) {
    await ack(socket, event, nonce, {
      ok: false,
      message: "The bridge is archived",
    });
    return;
  }

  await ack(socket, event, nonce, await action(userId, bridge));
};
