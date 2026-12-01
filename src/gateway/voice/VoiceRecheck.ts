import { channelsTable, db } from "@mutualzz/database";
import { ChannelType, type Snowflake } from "@mutualzz/types";
import { and, eq } from "drizzle-orm";
import { logger } from "../Logger.ts";
import { VoiceStateRedis } from "./VoiceState.redis";
import { VoiceStateService } from "./VoiceState.service";

const RECHECK_DELAY_MS = 300;

const pendingRechecks = new Map<string, NodeJS.Timeout>();

async function recheckSpaceVoice(spaceId: string) {
  const channels = await db
    .select({ id: channelsTable.id })
    .from(channelsTable)
    .where(
      and(
        eq(channelsTable.spaceId, BigInt(spaceId)),
        eq(channelsTable.type, ChannelType.Voice),
      ),
    );

  const statesByChannel = await Promise.all(
    channels.map((channel) =>
      VoiceStateRedis.listChannelStates(spaceId, channel.id.toString()),
    ),
  );

  for (const state of statesByChannel.flat()) {
    try {
      await VoiceStateService.recheckMemberVoice(spaceId, state.userId);
    } catch (error) {
      logger.error(
        `Failed to recheck voice permissions of ${state.userId} in ${spaceId}:`,
        error,
      );
    }
  }
}

export function scheduleVoiceRecheck(spaceId: Snowflake) {
  const key = String(spaceId);
  if (pendingRechecks.has(key)) return;

  const timer = setTimeout(() => {
    pendingRechecks.delete(key);
    recheckSpaceVoice(key).catch((error: unknown) => {
      logger.error(`Voice permission recheck failed for ${key}:`, error);
    });
  }, RECHECK_DELAY_MS);
  timer.unref();
  pendingRechecks.set(key, timer);
}
