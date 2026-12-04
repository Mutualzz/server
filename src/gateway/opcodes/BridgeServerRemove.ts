import { DiscordRemote } from "@mutualzz/bot/bridge/DiscordRemote";
import { BridgeRemote } from "@mutualzz/minecraft";
import type { GatewayPayload } from "@mutualzz/types";
import { gatewayBridgeServerRemovePayload } from "@mutualzz/validators";
import type { WebSocket } from "../util/WebSocket";
import {
  ackInvalidBridgeRequest,
  runAsBridgeAdmin,
} from "./BridgeAdminRequest";

export async function onBridgeServerRemove(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayBridgeServerRemovePayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidBridgeRequest(
      this,
      "BridgeServerRemoveAck",
      d,
      "Invalid request",
    );
  const { nonce, bridgeId, serverId } = parsed.data;

  await runAsBridgeAdmin(
    this,
    "BridgeServerRemoveAck",
    nonce,
    bridgeId,
    async (_userId, bridge) => {
      await BridgeRemote.removeServer(bridge.id.toString(), serverId);
      void DiscordRemote.reloadBindings();
      return { ok: true, serverId };
    },
  );
}
