import type { GatewayPayload } from "@mutualzz/types";
import { canTypeInChannel, emitTypingStart } from "@mutualzz/util";
import { gatewayTypingStartPayload } from "@mutualzz/validators";
import type { WebSocket } from "../util/WebSocket";

export async function onTypingStart(this: WebSocket, { d }: GatewayPayload) {
  const { userId } = this;
  if (!userId) return;

  const parsed = gatewayTypingStartPayload.safeParse(d);
  if (!parsed.success) return;
  const { channelId } = parsed.data;

  if (!(await canTypeInChannel(userId, channelId))) return;

  emitTypingStart(userId, channelId);
}
