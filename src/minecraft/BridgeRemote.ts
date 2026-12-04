import { remote, remoteVoid } from "@mutualzz/util/Services.ts";
import type { InventoryEditOp } from "@mutualzz/validators";
import { removeBridgeServer } from "./BridgeServers";
import {
  cancelInventoryEdit,
  createInventoryEdit,
  InventoryEditError,
  serializeInventoryEdit,
} from "./InventoryEdits";
import {
  addInventoryViewer,
  removeInventoryViewer,
  removeSessionInventoryViewers,
  requestInventoryWatch,
} from "./InventoryViewers";
import { findOnlinePlayer } from "./OnlinePlayers";
import {
  type ServerSettingsPatch,
  updateServerSettings,
} from "./ServerSettings";
import { sendToSocket, sessionsForBridge } from "./SessionRegistry";

type InventoryEditResult<Value> =
  | { ok: true; value: Value }
  | { ok: false; message: string };

const asInventoryResult = async <Value>(
  action: () => Promise<Value>,
): Promise<InventoryEditResult<Value>> => {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    if (error instanceof InventoryEditError)
      return { ok: false, message: error.message };
    throw error;
  }
};

export const unwrapInventoryResult = <Value>(
  result: InventoryEditResult<Value>,
) => {
  if (!result.ok) throw new InventoryEditError(result.message);
  return result.value;
};

export const BridgeRemote = {
  removeServer: remoteVoid(
    "bridge",
    "bridge.removeServer",
    (bridgeId: string, serverId: string) =>
      removeBridgeServer(BigInt(bridgeId), serverId),
  ),
  updateServerSettings: remote(
    "bridge",
    "bridge.updateServerSettings",
    (bridgeId: string, serverId: string, patch: ServerSettingsPatch) =>
      updateServerSettings(BigInt(bridgeId), serverId, patch),
  ),
  createInventoryEdit: remote(
    "bridge",
    "bridge.createInventoryEdit",
    (input: {
      bridgeId: string;
      serverId: string;
      minecraftUuid: string;
      op: InventoryEditOp;
      createdById: string;
    }) =>
      asInventoryResult(async () =>
        serializeInventoryEdit(
          await createInventoryEdit({
            ...input,
            bridgeId: BigInt(input.bridgeId),
            createdById: BigInt(input.createdById),
          }),
        ),
      ),
  ),
  cancelInventoryEdit: remote(
    "bridge",
    "bridge.cancelInventoryEdit",
    (bridgeId: string, editId: string) =>
      asInventoryResult(() =>
        cancelInventoryEdit(BigInt(bridgeId), BigInt(editId)),
      ),
  ),
  addInventoryViewer: remoteVoid(
    "bridge",
    "bridge.addInventoryViewer",
    (
      bridgeId: string,
      minecraftUuid: string,
      sessionId: string,
      userId: string,
    ) => addInventoryViewer(bridgeId, minecraftUuid, sessionId, userId),
  ),
  removeInventoryViewer: remoteVoid(
    "bridge",
    "bridge.removeInventoryViewer",
    (bridgeId: string, minecraftUuid: string, sessionId: string) =>
      removeInventoryViewer(bridgeId, minecraftUuid, sessionId),
  ),
  removeSessionInventoryViewers: remoteVoid(
    "bridge",
    "bridge.removeSessionInventoryViewers",
    (sessionId: string) => removeSessionInventoryViewers(sessionId),
  ),
  requestInventoryWatch: remoteVoid(
    "bridge",
    "bridge.requestInventoryWatch",
    (bridgeId: string, serverId: string, minecraftUuid: string) =>
      requestInventoryWatch(bridgeId, serverId, minecraftUuid),
  ),
  sendVoiceResult: remoteVoid(
    "bridge",
    "bridge.sendVoiceResult",
    (minecraftUuid: string, result: Record<string, unknown>) => {
      const found = findOnlinePlayer(minecraftUuid);
      if (!found) return;
      for (const session of sessionsForBridge(found.bridgeId)) {
        if (session.serverId !== found.player.serverId) continue;
        sendToSocket(session.socket, {
          op: "dispatch",
          t: "VOICE_RESULT",
          d: result,
        });
      }
    },
  ),
};
