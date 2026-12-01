import { minecraftSettingsUpdateData } from "@mutualzz/validators";
import { updateServerSettings } from "../ServerSettings.ts";
import { sendToSocket, type MinecraftSession } from "../SessionRegistry";
import type { MinecraftPayload } from "../types";

export const handleSettingsUpdate = async (
  session: MinecraftSession,
  payload: MinecraftPayload,
) => {
  const parsed = minecraftSettingsUpdateData.safeParse(payload.d);
  if (!parsed.success) {
    const requestId =
      typeof (payload.d as { requestId?: unknown } | undefined)?.requestId ===
      "string"
        ? (payload.d as { requestId: string }).requestId
        : "";
    sendToSocket(session.socket, {
      op: "settings_result",
      d: {
        requestId,
        ok: false,
        message: parsed.error.issues[0]?.message ?? "Invalid settings",
      },
    });
    return;
  }

  const { requestId, settings } = parsed.data;
  const saved = await updateServerSettings(
    BigInt(session.bridgeId),
    session.serverId,
    settings,
  );
  sendToSocket(session.socket, {
    op: "settings_result",
    d: saved
      ? { requestId, ok: true, settings: saved }
      : {
          requestId,
          ok: false,
          message: "This server is not on the bridge anymore",
        },
  });
};
