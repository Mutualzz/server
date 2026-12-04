import { remoteVoid } from "@mutualzz/util/Services.ts";
import { MinecraftVoicePeers } from "./MinecraftVoicePeers.ts";
import type { MinecraftVoiceJoinPayload } from "./VoicePeerSession.ts";

export const MinecraftVoiceRemote = {
  join: remoteVoid(
    "bridge",
    "minecraftVoice.join",
    async (payload: MinecraftVoiceJoinPayload) => {
      await MinecraftVoicePeers.join(payload);
    },
  ),
};
