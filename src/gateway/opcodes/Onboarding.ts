import { setCache } from "@mutualzz/cache";
import { db, userSettingsTable } from "@mutualzz/database";
import { normalizeUserSettings, type GatewayPayload } from "@mutualzz/types";
import { emitEvent } from "@mutualzz/util";
import {
  gatewayNoncePayload,
  gatewayOnboardingUpdatePayload,
} from "@mutualzz/validators";
import { and, eq, isNotNull } from "drizzle-orm";
import { logger } from "../Logger";
import { Send } from "../util/Send";
import { SessionRuntime } from "../util/SessionRuntime";
import type { WebSocket } from "../util/WebSocket";

type AckResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; message: string };

const ack = (socket: WebSocket, nonce: string, result: AckResult) =>
  Send(socket, {
    op: "Dispatch",
    t: "OnboardingAck",
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
    d: { nonce, ...result },
  });

export async function onOnboardingUpdate(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const { userId } = this;
  if (!userId) return;

  const parsed = gatewayOnboardingUpdatePayload.safeParse(d);
  if (!parsed.success) {
    const request = gatewayNoncePayload.safeParse(d);
    if (request.success)
      await ack(this, request.data.nonce, {
        ok: false,
        message: "Invalid request",
      });
    return;
  }
  const { nonce, step } = parsed.data;

  try {
    const [settingsRow] = await db
      .update(userSettingsTable)
      .set({
        onboardingStep: step,
        ...(step === null ? { showTour: true } : {}),
      })
      .where(
        and(
          eq(userSettingsTable.userId, BigInt(userId)),
          isNotNull(userSettingsTable.onboardingStep),
        ),
      )
      .returning();

    if (!settingsRow) return await ack(this, nonce, { ok: true, step: null });

    const settings = normalizeUserSettings(settingsRow);
    await setCache("userSettings", userId, settings);
    await emitEvent({
      event: "UserSettingsUpdate",
      user_id: userId,
      data: settings,
    });

    await ack(this, nonce, { ok: true, step: settings.onboardingStep });
  } catch (error) {
    logger.error("Failed to update onboarding", error);
    await ack(this, nonce, { ok: false, message: "Something went wrong" });
  }
}
