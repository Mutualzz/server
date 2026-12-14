import { channelFlags, spaceFlags } from "@mutualzz/bitfield";
import { deleteCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  channelsTable,
  db,
  messagesTable,
  nsfwScansTable,
  postsTable,
  spacesTable,
  staffActionsTable,
} from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  type APIAttachment,
  type APIMessageEmbed,
  type APISpace,
  type StaffActionType,
} from "@mutualzz/types";
import { eq, sql } from "drizzle-orm";
import { execNormalized } from "../dbHelpers.ts";
import { attachSpaceTheme, getChannel } from "../Helpers.ts";
import { emitEvent } from "../RabbitMQ.ts";
import { Snowflake } from "../Snowflake.ts";
import { notifyUploader } from "./notices.ts";
import { holdMediaOfUnmarkedPost } from "./postUnmark.ts";
import {
  attachmentObjectKey,
  IS_TEST_ENVIRONMENT,
  publishMessageUpdate,
  publishPostUpdate,
  removeAttachmentForStaff,
} from "./scans.ts";

interface StaffNsfwChange {
  nsfw: boolean;
  locked: boolean;
  actorId: string;
  reason?: string;
}

type MediaTarget =
  | { kind: "message"; id: bigint }
  | { kind: "post"; id: bigint };

const lockedFlags = (
  column: typeof spacesTable.flags | typeof channelsTable.flags,
  mask: bigint,
  locked: boolean,
) =>
  locked
    ? sql`${column} | ${mask.toString()}::bigint`
    : sql`${column} & ~(${mask.toString()}::bigint)`;

const actionReason = (
  label: string,
  { nsfw, locked, reason }: Omit<StaffNsfwChange, "actorId">,
) =>
  [label, nsfw && locked ? "locked" : null, reason].filter(Boolean).join(" · ");

const logStaffAction = (values: {
  actorId: string;
  targetId: bigint | null;
  spaceId?: bigint | null;
  action: StaffActionType;
  reason: string;
}) =>
  db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(values.actorId),
    targetId: values.targetId,
    spaceId: values.spaceId ?? null,
    action: values.action,
    reason: values.reason,
  });

const publishSpaceUpdate = async (row: typeof spacesTable.$inferSelect) => {
  const space = await execNormalized<APISpace>(Promise.resolve(row));
  if (!space) return;
  await Promise.all([
    setCache("space", space.id, space),
    invalidateCache("spaceHydrated", space.id),
  ]);
  await emitEvent({
    event: "SpaceUpdate",
    space_id: space.id,
    data: await attachSpaceTheme(space),
  });
};

const publishChannelUpdate = async (row: typeof channelsTable.$inferSelect) => {
  const channelId = row.id.toString();
  await deleteCache("channel", channelId);
  if (row.spaceId)
    await invalidateCache("spaceHydrated", row.spaceId.toString());
  const channel = await getChannel(channelId);
  if (!channel) return;
  await emitEvent({
    event: "ChannelUpdate",
    channel_id: channelId,
    data: channel,
  });
};

export const setSpaceNsfwByStaff = async (
  spaceId: string,
  change: StaffNsfwChange,
) => {
  const [row] = await db
    .update(spacesTable)
    .set({
      nsfw: change.nsfw,
      flags: lockedFlags(
        spacesTable.flags,
        spaceFlags.NsfwLocked,
        change.nsfw && change.locked,
      ),
    })
    .where(eq(spacesTable.id, BigInt(spaceId)))
    .returning();
  if (!row) throw new HttpException(HttpStatusCode.NotFound, "Space not found");

  await logStaffAction({
    actorId: change.actorId,
    targetId: row.ownerId,
    spaceId: row.id,
    action: `nsfw.space.${change.nsfw ? "mark" : "unmark"}`,
    reason: actionReason(`${row.name} (${row.id})`, change),
  });
  await publishSpaceUpdate(row);
  return row;
};

export const setChannelNsfwByStaff = async (
  channelId: string,
  change: StaffNsfwChange,
) => {
  const [row] = await db
    .update(channelsTable)
    .set({
      nsfw: change.nsfw,
      flags: lockedFlags(
        channelsTable.flags,
        channelFlags.NsfwLocked,
        change.nsfw && change.locked,
      ),
    })
    .where(eq(channelsTable.id, BigInt(channelId)))
    .returning();
  if (!row?.spaceId)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

  const space = await db.query.spacesTable.findFirst({
    where: eq(spacesTable.id, row.spaceId),
    columns: { ownerId: true },
  });

  await logStaffAction({
    actorId: change.actorId,
    targetId: space?.ownerId ?? null,
    spaceId: row.spaceId,
    action: `nsfw.channel.${change.nsfw ? "mark" : "unmark"}`,
    reason: actionReason(`#${row.name ?? row.id} (${row.id})`, change),
  });
  await publishChannelUpdate(row);
  return row;
};

export const setPostNsfwByStaff = async (
  postId: string,
  change: StaffNsfwChange,
) => {
  const post = await db.query.postsTable.findFirst({
    where: eq(postsTable.id, BigInt(postId)),
  });
  if (!post) throw new HttpException(HttpStatusCode.NotFound, "Post not found");

  const unmarkedMedia =
    !change.nsfw && post.nsfw
      ? await holdMediaOfUnmarkedPost({
          id: post.id.toString(),
          authorId: post.authorId.toString(),
          content: post.content,
          attachments: post.attachments,
          embeds: post.embeds,
        })
      : null;

  await db
    .update(postsTable)
    .set({
      nsfw: change.nsfw,
      nsfwDetected: change.nsfw && change.locked,
      ...(unmarkedMedia ?? {}),
    })
    .where(eq(postsTable.id, post.id));

  await logStaffAction({
    actorId: change.actorId,
    targetId: post.authorId,
    action: `nsfw.post.${change.nsfw ? "mark" : "unmark"}`,
    reason: actionReason(`Post ${post.id}`, change),
  });
  await publishPostUpdate(post.id);
};

const loadMedia = async (target: MediaTarget) => {
  if (target.kind === "message") {
    const message = await db.query.messagesTable.findFirst({
      where: eq(messagesTable.id, target.id),
      columns: {
        id: true,
        authorId: true,
        channelId: true,
        attachments: true,
        embeds: true,
      },
    });
    if (!message) return null;
    const channel = await getChannel(message.channelId.toString());
    return {
      authorId: message.authorId,
      channelId: message.channelId,
      spaceId: channel?.spaceId ? BigInt(channel.spaceId) : null,
      attachments: (message.attachments ?? []) as APIAttachment[],
      embeds: (message.embeds ?? []) as APIMessageEmbed[],
    };
  }

  const post = await db.query.postsTable.findFirst({
    where: eq(postsTable.id, target.id),
    columns: { id: true, authorId: true, attachments: true, embeds: true },
  });
  if (!post) return null;
  return {
    authorId: post.authorId,
    channelId: null,
    spaceId: null,
    attachments: (post.attachments ?? []) as APIAttachment[],
    embeds: (post.embeds ?? []) as APIMessageEmbed[],
  };
};

const requireMedia = async (target: MediaTarget) => {
  const media = await loadMedia(target);
  if (!media)
    throw new HttpException(
      HttpStatusCode.NotFound,
      `This ${target.kind} was deleted or is no longer available`,
    );
  return media;
};

export const removeAttachmentByStaff = async (
  target: MediaTarget,
  attachmentId: string,
  actorId: string,
  reason?: string,
) => {
  const media = await requireMedia(target);
  const attachment = media.attachments.find(
    (candidate) => candidate.id === attachmentId,
  );
  if (!attachment)
    throw new HttpException(HttpStatusCode.NotFound, "Attachment not found");

  const uploaderId = media.authorId;
  if (!uploaderId)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "The account that sent this file no longer exists, take the message down instead",
    );

  const objectKey = attachment.url ? attachmentObjectKey(attachment.url) : null;
  if (!objectKey || attachment.nsfwStatus === "removed")
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This file was already removed",
    );

  const [scan] = await db
    .insert(nsfwScansTable)
    .values({
      id: BigInt(Snowflake.generate()),
      targetType:
        target.kind === "message" ? "message_attachment" : "post_attachment",
      targetId: target.id,
      itemId: attachment.id,
      channelId: media.channelId,
      spaceId: media.spaceId,
      uploaderId,
      objectKey,
      contentType: attachment.contentType,
      status: "confirmed",
      action: "removed",
      reviewedById: BigInt(actorId),
      reviewedAt: new Date(),
      isTest: IS_TEST_ENVIRONMENT,
    })
    .returning();

  const applied = await removeAttachmentForStaff(scan);
  await db
    .update(nsfwScansTable)
    .set({
      removedKey: applied?.removedKey ?? null,
      originalItem: applied?.originalItem ?? null,
      ...(applied ? {} : { status: "gone" }),
    })
    .where(eq(nsfwScansTable.id, scan.id));
  if (!applied) return;

  await logStaffAction({
    actorId,
    targetId: media.authorId,
    spaceId: media.spaceId,
    action: `content.remove_media.${target.kind}`,
    reason: [`Safety review ${scan.id}`, reason].filter(Boolean).join(": "),
  });
  await notifyUploader(scan, "removed", {
    filename: attachment.filename,
    afterReview: true,
  });
};

export const removeEmbedByStaff = async (
  target: MediaTarget,
  embedIndex: number,
  embedUrl: string,
  actorId: string,
  reason?: string,
) => {
  const media = await requireMedia(target);
  const embed = media.embeds[embedIndex];
  if (!embed || (embed.url ?? "") !== embedUrl)
    throw new HttpException(
      HttpStatusCode.Conflict,
      "This preview changed, reload the report and try again",
    );

  const embeds = media.embeds.filter((_embed, index) => index !== embedIndex);

  if (target.kind === "message") {
    await db
      .update(messagesTable)
      .set({ embeds })
      .where(eq(messagesTable.id, target.id));
    await publishMessageUpdate(
      target.id,
      media.channelId!.toString(),
      (media.authorId ?? BigInt(actorId)).toString(),
    );
  } else {
    await db
      .update(postsTable)
      .set({ embeds })
      .where(eq(postsTable.id, target.id));
    await publishPostUpdate(target.id);
  }

  await logStaffAction({
    actorId,
    targetId: media.authorId,
    spaceId: media.spaceId,
    action: `content.remove_media.${target.kind}`,
    reason: [`Link preview ${embedUrl}`, reason].filter(Boolean).join(": "),
  });
};
