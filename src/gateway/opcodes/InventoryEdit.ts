import { bridgesTable, db } from "@mutualzz/database";
import {
  BridgeRemote,
  InventoryEditError,
  unwrapInventoryResult,
  userHasBridgePermission,
  userOutranksPlayer,
} from "@mutualzz/minecraft";
import type { GatewayPayload } from "@mutualzz/types";
import {
  gatewayInventoryEditCancelPayload,
  gatewayInventoryEditPayload,
  gatewayNoncePayload,
} from "@mutualzz/validators";
import { eq } from "drizzle-orm";
import { Send } from "../util/Send";
import { SessionRuntime } from "../util/SessionRuntime";
import type { WebSocket } from "../util/WebSocket";

type AckResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; message: string };

const EDIT_PERMISSION = "ManageMinecraftInventories";

const findEditableBridge = async (userId: string, bridgeId: string) => {
  const bridge = await db.query.bridgesTable.findFirst({
    where: eq(bridgesTable.id, BigInt(bridgeId)),
  });
  if (!bridge) return null;
  return (await userHasBridgePermission(userId, bridge, EDIT_PERMISSION))
    ? bridge
    : null;
};

const ack = (socket: WebSocket, nonce: string, result: AckResult) =>
  Send(socket, {
    op: "Dispatch",
    t: "BridgeInventoryEditAck",
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
    d: { nonce, ...result },
  });

const ackInvalid = async (socket: WebSocket, d: unknown) => {
  const parsed = gatewayNoncePayload.safeParse(d);
  if (parsed.success) {
    await ack(socket, parsed.data.nonce, {
      ok: false,
      message: "Invalid edit",
    });
  }
};

const runAsInventoryManager = async (
  socket: WebSocket,
  nonce: string,
  bridgeId: string,
  action: (
    userId: string,
    bridge: typeof bridgesTable.$inferSelect,
  ) => Promise<Record<string, unknown>>,
) => {
  const { userId } = socket;
  if (!userId) return;

  const bridge = await findEditableBridge(userId, bridgeId);
  if (!bridge) {
    await ack(socket, nonce, { ok: false, message: "Missing permissions" });
    return;
  }

  try {
    await ack(socket, nonce, { ok: true, ...(await action(userId, bridge)) });
  } catch (error) {
    if (!(error instanceof InventoryEditError)) throw error;
    await ack(socket, nonce, { ok: false, message: error.message });
  }
};

export async function onInventoryEdit(this: WebSocket, { d }: GatewayPayload) {
  const parsed = gatewayInventoryEditPayload.safeParse(d);
  if (!parsed.success) return ackInvalid(this, d);
  const { nonce, bridgeId, minecraftUuid, serverId, op } = parsed.data;

  await runAsInventoryManager(this, nonce, bridgeId, async (userId, bridge) => {
    if (
      !(await userOutranksPlayer(
        userId,
        bridge,
        minecraftUuid,
        EDIT_PERMISSION,
      ))
    )
      throw new InventoryEditError("Role hierarchy prevents this action");
    const edit = unwrapInventoryResult(
      await BridgeRemote.createInventoryEdit({
        bridgeId,
        serverId,
        minecraftUuid,
        op,
        createdById: userId,
      }),
    );
    return { edit };
  });
}

export async function onInventoryEditCancel(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayInventoryEditCancelPayload.safeParse(d);
  if (!parsed.success) return ackInvalid(this, d);
  const { nonce, bridgeId, editId } = parsed.data;

  await runAsInventoryManager(this, nonce, bridgeId, async () => ({
    cancelled: unwrapInventoryResult(
      await BridgeRemote.cancelInventoryEdit(bridgeId, editId),
    ),
  }));
}
