import { deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  allowLongStatements,
  db,
  spacesTable,
  staffActionsTable,
} from "@mutualzz/database";
import type { StaffActionType } from "@mutualzz/types";
import { emitEvent, fireAndForget, Snowflake } from "@mutualzz/util";
import { eq } from "drizzle-orm";
import { handOverSpaceThemes } from "./themeSharing.ts";
import { clearTypingEmojisLater } from "./typingEmojiCleanup.ts";
import { deleteSpaceImage, type SpaceImageKind } from "./spaceImages.ts";

export async function deleteSpaceAsStaff(
  space: {
    id: bigint;
    icon: string | null;
    banner: string | null;
    inviteBackground: string | null;
  },
  actorId: string,
  reason: string,
) {
  await handOverSpaceThemes([space.id]);

  await db.transaction(async (tx) => {
    await allowLongStatements(tx);
    await tx.delete(spacesTable).where(eq(spacesTable.id, space.id));
  });

  const spaceId = space.id.toString();

  void deleteCache("space", spaceId);
  clearTypingEmojisLater({ spaceId });
  void deleteCache("spaceMembers", spaceId);
  void invalidateCache("spaceHydrated", spaceId);

  fireAndForget(
    () =>
      emitEvent({
        event: "SpaceDelete",
        space_id: spaceId,
        data: { id: spaceId },
      }),
    { label: "event:SpaceDelete (staff.deleteSpace)" },
  );

  const spaceImageKinds: SpaceImageKind[] = [
    "icon",
    "banner",
    "inviteBackground",
  ];
  for (const kind of spaceImageKinds) {
    const hash = space[kind];
    if (!hash) continue;
    fireAndForget(() => deleteSpaceImage(kind, spaceId, hash), {
      label: `s3:delete-space-${kind} (staff.deleteSpace)`,
    });
  }

  await db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: null,
    spaceId: space.id,
    action: "space.delete" satisfies StaffActionType,
    reason,
  });
}
