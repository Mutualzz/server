import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  allowLongStatements,
  db,
  spacesTable,
  staffActionsTable,
} from "@mutualzz/database";
import type { StaffActionType } from "@mutualzz/types";
import {
  bucketName,
  emitEvent,
  fireAndForget,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import { eq } from "drizzle-orm";
import { handOverSpaceThemes } from "./themeSharing.ts";
import { clearTypingEmojisLater } from "./typingEmojiCleanup.ts";

export async function deleteSpaceAsStaff(
  space: { id: bigint; icon: string | null },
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

  if (space.icon) {
    const isGif = space.icon.startsWith("a_");
    const storedExt = isGif ? "gif" : "png";

    fireAndForget(
      async () => {
        await s3Client.send(
          new DeleteObjectCommand({
            Bucket: bucketName,
            Key: `icons/spaces/${spaceId}/${space.icon}.${storedExt}`,
          }),
        );
      },
      { label: "s3:delete-space-icon (staff.deleteSpace)" },
    );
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
