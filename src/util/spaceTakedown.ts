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
import { spaceGuideResourceImages } from "./spaceGuide.ts";
import { spaceEventCoverImages } from "./spaceEvents.ts";
import { deleteSpaceImage, SPACE_COLUMN_IMAGE_KINDS } from "./spaceImages.ts";

export async function deleteSpaceAsStaff(
  space: {
    id: bigint;
    icon: string | null;
    banner: string | null;
    inviteBackground: string | null;
    guideBanner: string | null;
  },
  actorId: string,
  reason: string,
) {
  await handOverSpaceThemes([space.id]);
  const guideImages = await spaceGuideResourceImages(space.id.toString());
  const eventCovers = await spaceEventCoverImages(space.id.toString());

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

  for (const kind of SPACE_COLUMN_IMAGE_KINDS) {
    const hash = space[kind];
    if (!hash) continue;
    fireAndForget(() => deleteSpaceImage(kind, spaceId, hash), {
      label: `s3:delete-space-${kind} (staff.deleteSpace)`,
    });
  }
  for (const hash of guideImages)
    fireAndForget(() => deleteSpaceImage("guideResource", spaceId, hash), {
      label: "s3:delete-space-guideResource (staff.deleteSpace)",
    });
  for (const hash of eventCovers)
    fireAndForget(() => deleteSpaceImage("eventCover", spaceId, hash), {
      label: "s3:delete-space-eventCover (staff.deleteSpace)",
    });

  await db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: null,
    spaceId: space.id,
    action: "space.delete" satisfies StaffActionType,
    reason,
  });
}
