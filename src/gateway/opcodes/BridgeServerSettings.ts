import { BridgeRemote } from "@mutualzz/minecraft";
import type { GatewayPayload } from "@mutualzz/types";
import { gatewayBridgeServerSettingsPayload } from "@mutualzz/validators";
import type { WebSocket } from "../util/WebSocket";
import {
  ackInvalidBridgeRequest,
  runAsBridgeAdmin,
} from "./BridgeAdminRequest";

export async function onBridgeServerSettings(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayBridgeServerSettingsPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidBridgeRequest(
      this,
      "BridgeServerSettingsAck",
      d,
      parsed.error.issues[0]?.message ?? "Invalid request",
    );
  const { nonce, bridgeId, serverId, ...patch } = parsed.data;

  await runAsBridgeAdmin(
    this,
    "BridgeServerSettingsAck",
    nonce,
    bridgeId,
    async (_userId, bridge) => {
      const settings = await BridgeRemote.updateServerSettings(
        bridge.id.toString(),
        serverId,
        patch,
      );
      if (!settings)
        return {
          ok: false,
          message: "Minecraft server not found on this bridge",
        };
      return { ok: true, serverId, settings };
    },
  );
}
