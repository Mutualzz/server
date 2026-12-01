import { createAppSetupCode, redeemGameSetupCode } from "@mutualzz/minecraft";
import type { GatewayPayload } from "@mutualzz/types";
import {
  gatewayBridgeSetupCodePayload,
  gatewayBridgeSetupRedeemPayload,
} from "@mutualzz/validators";
import type { WebSocket } from "../util/WebSocket";
import {
  ackInvalidBridgeRequest,
  runAsBridgeAdmin,
} from "./BridgeAdminRequest";

export async function onBridgeSetupCode(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayBridgeSetupCodePayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidBridgeRequest(
      this,
      "BridgeSetupAck",
      d,
      "Invalid request",
    );
  const { nonce, bridgeId } = parsed.data;

  await runAsBridgeAdmin(
    this,
    "BridgeSetupAck",
    nonce,
    bridgeId,
    async (userId) => {
      const { code, expiresAt } = await createAppSetupCode(bridgeId, userId);
      return { ok: true, code, expiresAt: expiresAt.toISOString() };
    },
  );
}

export async function onBridgeSetupRedeem(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const parsed = gatewayBridgeSetupRedeemPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalidBridgeRequest(
      this,
      "BridgeSetupAck",
      d,
      "Invalid or expired code",
    );
  const { nonce, bridgeId, code } = parsed.data;

  await runAsBridgeAdmin(this, "BridgeSetupAck", nonce, bridgeId, (userId) =>
    redeemGameSetupCode(code, bridgeId, userId),
  );
}
