import { deleteCache, invalidateCache } from "@mutualzz/cache";
import { db, spaceMembersTable } from "@mutualzz/database";
import type { SpaceAuditLogAction } from "@mutualzz/types";
import { and, eq } from "drizzle-orm";
import { fireAndForgetAll } from "./fireAndForget.ts";
import { emitEvent, getMember } from "@mutualzz/util";
import { recordSpaceAudit } from "./spaceAuditLog.ts";
import { isTimedOut } from "@mutualzz/bitfield";

interface ApplyMemberTimeoutOptions {
  spaceId: string;
  userId: string;
  previousTimeoutUntil: Date | string | null | undefined;
  nextTimeout: Date | null;
  actorId: string | null;
  audit: {
    action: SpaceAuditLogAction;
    reason?: string | null;
    metadata?: Record<string, unknown>;
  } | null;
}

export async function applyMemberTimeout({
  spaceId,
  userId,
  previousTimeoutUntil,
  nextTimeout,
  actorId,
  audit,
}: ApplyMemberTimeoutOptions) {
  const previousTimeout = isTimedOut(previousTimeoutUntil)
    ? new Date(previousTimeoutUntil as Date | string)
    : null;

  await db
    .update(spaceMembersTable)
    .set({ timeoutUntil: nextTimeout })
    .where(
      and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        eq(spaceMembersTable.userId, BigInt(userId)),
      ),
    )
    .execute();

  await deleteCache("spaceMember", `${spaceId}:${userId}`);
  await invalidateCache("spaceMembers", spaceId);
  await invalidateCache("spaceHydrated", spaceId);

  const updated = await getMember(spaceId, userId);

  if (audit && (nextTimeout || previousTimeout))
    recordSpaceAudit({
      spaceId,
      actorId,
      action: audit.action,
      targetId: userId,
      metadata: audit.metadata,
      changes: [
        {
          key: "timeoutUntil",
          old: previousTimeout?.toISOString() ?? null,
          new: nextTimeout?.toISOString() ?? null,
        },
      ],
      reason: audit.reason ?? null,
    });

  fireAndForgetAll([
    ...(nextTimeout
      ? [
          {
            label: "voice:kickMemberFromVoice",
            run: async () => {
              const { VoiceRemote } = await import("@mutualzz/gateway");
              await VoiceRemote.kickMemberFromVoice(
                spaceId,
                userId,
                "Timed out",
              );
            },
          },
        ]
      : []),
    ...(updated
      ? [
          {
            label: "event:SpaceMemberUpdate",
            run: () =>
              emitEvent({
                event: "SpaceMemberUpdate",
                space_id: spaceId,
                data: updated,
              }),
          },
        ]
      : []),
  ]);

  return updated;
}
