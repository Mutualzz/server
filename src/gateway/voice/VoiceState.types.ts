import type { Snowflake, VoiceClient } from "@mutualzz/types";

export interface VoiceState {
    userId: Snowflake;
    spaceId: Snowflake | null;
    channelId: Snowflake | null;

    selfMute: boolean;
    selfDeaf: boolean;
    selfVideo?: boolean;
    selfStream?: boolean;

    spaceMute: boolean;
    spaceDeaf: boolean;

    sessionId: string;
    updatedAt: number;
    joinedAt: number;

    client?: VoiceClient;
}

export interface VoiceStateUpdateBody {
    spaceId: Snowflake | null;
    channelId: Snowflake | null;
    selfMute?: boolean;
    selfDeaf?: boolean;
    selfVideo?: boolean;
    selfStream?: boolean;
    /** Request fresh voice server credentials (e.g. after RTC disconnect). */
    refreshRtc?: boolean;
    client?: VoiceClient;
}
