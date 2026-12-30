import {
  addMentionedThreadMembers,
  getThreadMetadataRow,
  recordThreadMessage,
} from "../threads";
import { getCache, invalidateCache, setCache } from "@mutualzz/cache";
import {
  countSpaceEmojiUses,
  countSpaceStickerUses,
  emojiKeysInContent,
} from "../topExpressions";
import {
  channelRecipientsTable,
  db,
  messagesTable,
  postsTable,
  spaceMembersTable,
  spaceMemberRolesTable,
  messageMentionsTable,
  toPublicUser,
} from "@mutualzz/database";
import {
  type APIAttachment,
  type APIComponentRow,
  type APIMessage,
  type APIMessageEmbed,
  type APIMessageInteraction,
  type APIPost,
  type APIPrivateUser,
  type AuthorizingIntegrationOwners,
  ChannelType,
  getInstallingUserId,
  HttpException,
  HttpStatusCode,
  isThreadChannelType,
  type MentionType,
  MessageType,
  shouldIncrementMentionCount,
} from "@mutualzz/types";
import {
  attachHashtagsToPosts,
  buildEmbeds,
  emitEvent,
  execNormalized,
  fireAndForgetAll,
  getChannel,
  getMember,
  getSpace,
  incrementMentionCounts,
  isChannelRecipient,
  publicUserColumns,
  requireChannelPermissions,
  requireNotRestricted,
  resolveExpressions,
  hydrateMessagesForResponse,
  sanitizeContent,
  sendMessagePushNotifications,
  setChannelLastMessageId,
  Snowflake,
  validateMessageStickers,
  resolveChannelNotificationsForUsers,
  requireBotForComponents,
} from "@mutualzz/util";
import {
  maskMarkdownEscapesAndCode,
  type validateMessageBodyPut,
} from "@mutualzz/validators";
import { and, eq, ne, sql } from "drizzle-orm";
import { messageFlags } from "@mutualzz/bitfield";
import { createSystemMessage } from "@mutualzz/util/systemUser";
import {
  assertDmPrivacy,
  hasBlockWith,
  loadOtherRecipientIds,
} from "@mutualzz/util/dmAccess.ts";
import {
  contentHasInviteLinks,
  resolveMessageCodedLinks,
} from "../codedLinks.ts";
import { PresenceService } from "@mutualzz/gateway/presence/Presence.service";
import { unavailableLike } from "@mutualzz/gateway/util/Calculations";
import { type z } from "zod";
import { isUnpublishedPost } from "../postVisibility.ts";
import { isNsfwChannel, isNsfwChannelId } from "../nsfw.ts";
import { screenEmbeds } from "../nsfwScan/linkPreviewCheck.ts";
import { uploadMessageAttachments } from "./attachments.ts";
import {
  prepareUploadedMedia,
  queueAttachmentScans,
} from "../nsfwScan/scans.ts";
import { bigintArray } from "../bigintArray.ts";
import { filterMessageRecipients } from "./messageRecipients.ts";
import {
  assertSlowmodeReady,
  isSlowmodeActiveFor,
  reserveSlowmodeSlot,
} from "./slowmode.ts";
import { enforceAutoMod } from "../automod/enforce.ts";
import { completeChatGuideTodos } from "../spaceGuide.ts";
import { resolveComponentEmojis } from "./componentEmojis.ts";
import { withComponentText } from "./componentText.ts";

type MessageBody = z.infer<typeof validateMessageBodyPut>;

export interface CreateMessageInput extends Pick<
  MessageBody,
  | "content"
  | "nonce"
  | "repliedToId"
  | "mentionReply"
  | "expressionIds"
  | "sharedPostId"
  | "codedLinks"
> {
  author: APIPrivateUser;
  channelId: string;
  files?: Express.Multer.File[];
  spoilers?: boolean[];
  nsfwFlags?: boolean[];
  preparedAttachments?: APIAttachment[];
  skipSlowmode?: boolean;
  messageId?: string;
  forumPostStarter?: boolean;
  skipAutoMod?: boolean;
  interaction?: APIMessageInteraction;
  authorizingIntegrationOwners?: AuthorizingIntegrationOwners;
  components?: APIComponentRow[];
}

const MAX_POSTGRES_BIGINT = 9223372036854775807n;

export async function createMessage(input: CreateMessageInput) {
  const user = input.author;
  const { channelId } = input;
  const installingUserId = getInstallingUserId(
    input.authorizingIntegrationOwners,
  );
  const permissionUserId = installingUserId ?? user.id;

  requireNotRestricted(user);
  requireBotForComponents(user, input.components);

  const channel = await getChannel(channelId);

  if (!channel)
    throw new HttpException(HttpStatusCode.NotFound, "Channel not found");

  const isMessageSendable =
    channel.type === ChannelType.Voice ||
    channel.type === ChannelType.Text ||
    channel.type === ChannelType.DM ||
    channel.type === ChannelType.GroupDM ||
    isThreadChannelType(channel.type);

  if (!isMessageSendable)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Message cannot be sent in this channel",
    );

  const {
    content,
    nonce,
    repliedToId,
    mentionReply = true,
    expressionIds = [],
    sharedPostId,
    codedLinks = [],
  } = input;

  const rawSpoilers = input.spoilers ?? [];
  const uploadedFiles = input.files ?? [];
  const preparedAttachments = input.preparedAttachments ?? [];
  const attachmentCount = uploadedFiles.length + preparedAttachments.length;

  if (
    !content &&
    expressionIds.length === 0 &&
    attachmentCount === 0 &&
    !sharedPostId &&
    codedLinks.length === 0 &&
    !contentHasInviteLinks(content)
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Message must have content, stickers, or attachments",
    );

  switch (channel.type) {
    case ChannelType.DM:
    case ChannelType.GroupDM:
      if (!(await isChannelRecipient(channel.id, permissionUserId))) {
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not part of this DM Channel",
        );
      }
      break;
    default:
      if (
        channel.spaceId &&
        !(await getMember(channel.spaceId, permissionUserId, true))
      )
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You are not a member of this space",
        );
  }

  if (channel.spaceId) {
    const { permissions } = await requireChannelPermissions({
      channelId: channel.id,
      userId: permissionUserId,
      needed: input.forumPostStarter
        ? ["ViewChannel"]
        : ["ViewChannel", "SendMessages"],
    });

    if (isThreadChannelType(channel.type)) {
      const threadMetadata = await getThreadMetadataRow(String(channel.id));
      if (threadMetadata?.locked && !permissions.has("ManageThreads"))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This thread is locked",
        );
    }
  }

  if (channel.spaceId && attachmentCount > 0)
    await requireChannelPermissions({
      channelId: channel.id,
      userId: permissionUserId,
      needed: ["AttachFiles"],
    });

  if (nonce) {
    const nonceCacheKey = `nonce:${user.id}:${channel.id}:${nonce}`;
    let existingMessage = await getCache("message", nonceCacheKey);
    if (existingMessage) return { message: existingMessage, created: false };

    existingMessage = await execNormalized<APIMessage>(
      db.query.messagesTable.findFirst({
        with: {
          channel: true,
          repliedTo: true,
        },
        where: and(
          eq(messagesTable.nonce, BigInt(nonce)),
          eq(messagesTable.channelId, BigInt(channel.id)),
          eq(messagesTable.authorId, BigInt(user.id)),
        ),
      }),
    );

    if (existingMessage) {
      const [hydrated] = await hydrateMessagesForResponse(
        [
          {
            ...existingMessage,
            expressions: await resolveExpressions(
              existingMessage.content ?? "",
              existingMessage.expressionIds,
            ),
            expressionIds: (existingMessage.expressionIds ?? []).map((id) =>
              id.toString(),
            ),
          },
        ],
        user.id,
        false,
      );
      await setCache("message", nonceCacheKey, hydrated);
      return { message: hydrated, created: false };
    }
  }

  const slowmodeApplies =
    !input.skipSlowmode && (await isSlowmodeActiveFor(channel, user.id));
  if (slowmodeApplies) await assertSlowmodeReady(channel.id, user.id);

  if (channel.spaceId && !input.skipAutoMod)
    await enforceAutoMod({
      spaceId: channel.spaceId,
      author: user,
      source: "message",
      content: withComponentText(content, input.components ?? []),
      channelId: channel.id,
      parentChannelId: channel.parentId ?? null,
      notifyInChannel: true,
    });

  const components =
    input.components &&
    (await resolveComponentEmojis(input.components, {
      channelId: channel.id,
      userId: user.id,
      permissionUserId,
    }));

  let canUseExternalEmojis = false;
  let canEmbed = false;
  let canUseExternalStickers: boolean;
  let canMentionEveryone = false;

  if (channel.spaceId) {
    try {
      const { permissions } = await requireChannelPermissions({
        channelId: channel.id,
        userId: permissionUserId,
        needed: ["UseExternalStickers"],
        mode: "Any",
      });
      canUseExternalStickers = permissions.has("UseExternalStickers");
    } catch {
      canUseExternalStickers = false;
    }
  } else canUseExternalStickers = true;

  const validatedStickerIds = await validateMessageStickers({
    expressionIds,
    channel,
    userId: user.id,
    canUseExternalStickers,
  });

  if (channel.spaceId) {
    try {
      const { permissions } = await requireChannelPermissions({
        channelId: channel.id,
        userId: permissionUserId,
        needed: ["UseExternalEmojis", "EmbedLinks", "MentionEveryone"],
        mode: "Any",
      });

      canUseExternalEmojis = permissions.has("UseExternalEmojis");
      canEmbed = permissions.has("EmbedLinks");
      canMentionEveryone =
        !installingUserId && permissions.has("MentionEveryone");
    } catch {
      canUseExternalEmojis = false;
      canEmbed = false;
      canMentionEveryone = false;
    }
  }

  const effectiveCanEmbed = !channel.spaceId || canEmbed;

  const sanitizedContent = content
    ? await sanitizeContent(content, channel, user.id, canUseExternalEmojis)
    : null;

  if (channel.type === ChannelType.DM || channel.type === ChannelType.GroupDM) {
    const otherIds = await loadOtherRecipientIds(channel.id, permissionUserId);

    if (await hasBlockWith(permissionUserId, otherIds)) {
      if (!installingUserId) {
        const sysMsg = await createSystemMessage(
          channelId,
          "You cannot message this person",
          messageFlags.Ephemeral,
        );

        fireAndForgetAll([
          {
            label: `event:MessageCreate:ephemeral:${user.id}`,
            run: () =>
              emitEvent({
                event: "MessageCreate",
                user_id: user.id,
                data: sysMsg,
              }),
          },
        ]);
      }

      throw new HttpException(
        HttpStatusCode.Forbidden,
        "You cannot message this person",
      );
    }

    await assertDmPrivacy(channel, permissionUserId, otherIds);
  }

  const messageId = BigInt(input.messageId ?? Snowflake.generate());

  const isNsfwTarget = await isNsfwChannelId(channel.id);
  const requestsNsfwMedia =
    (input.nsfwFlags ?? []).some(Boolean) ||
    preparedAttachments.some((attachment) => attachment.nsfw);
  if (requestsNsfwMedia && !isNsfwTarget)
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "NSFW media can only be posted in NSFW channels",
    );

  const allUploaded: APIAttachment[] =
    preparedAttachments.length > 0
      ? preparedAttachments.map((attachment) =>
          isNsfwTarget ? { ...attachment, nsfw: true } : attachment,
        )
      : await uploadMessageAttachments(
          messageId.toString(),
          uploadedFiles,
          rawSpoilers,
          uploadedFiles.map(() => isNsfwTarget),
        );

  const { attachments, gifEmbeds } = prepareUploadedMedia(
    allUploaded,
    !isNsfwTarget,
  );

  const hydratedCodedLinks = await resolveMessageCodedLinks(
    sanitizedContent,
    codedLinks,
  );

  const linkPreviewContent =
    effectiveCanEmbed && sanitizedContent ? sanitizedContent : null;

  const postEmbeds: APIMessageEmbed[] = [];
  if (sharedPostId) {
    const sharedPost = await execNormalized<APIPost>(
      db.query.postsTable.findFirst({
        with: { author: { columns: publicUserColumns } },
        where: eq(postsTable.id, BigInt(sharedPostId)),
      }),
    );

    if (sharedPost && !isUnpublishedPost(sharedPost)) {
      if (sharedPost.nsfw) {
        const space = channel.spaceId ? await getSpace(channel.spaceId) : null;
        if (!channel.spaceId || !isNsfwChannel(channel, space))
          throw new HttpException(
            HttpStatusCode.Forbidden,
            "NSFW posts can only be shared in NSFW channels",
          );
      }

      const [hydratedSharedPost] = await attachHashtagsToPosts([sharedPost]);

      postEmbeds.push({
        type: "post",
        post: {
          id: hydratedSharedPost.id,
          authorId: hydratedSharedPost.authorId,
          author: hydratedSharedPost.author,
          content: hydratedSharedPost.content,
          attachments: hydratedSharedPost.attachments?.filter(
            (attachment) => !attachment.nsfwStatus,
          ),
          hashtags: hydratedSharedPost.hashtags,
          createdAt: hydratedSharedPost.createdAt,
        },
      });
    }
  }

  const embeds = [...gifEmbeds, ...postEmbeds];

  let repliedTo: APIMessage | null = null;
  if (repliedToId)
    repliedTo = await execNormalized<APIMessage>(
      db.query.messagesTable.findFirst({
        where: and(
          eq(messagesTable.id, BigInt(repliedToId)),
          eq(messagesTable.channelId, BigInt(channelId)),
        ),
      }),
    );

  if (slowmodeApplies)
    await reserveSlowmodeSlot(channel.id, user.id, channel.rateLimitPerUser);

  await queueAttachmentScans({
    targetType: "message_attachment",
    targetId: messageId.toString(),
    channelId: channel.id,
    spaceId: channel.spaceId,
    uploaderId: user.id,
    attachments,
  });

  const newMessage = await execNormalized<APIMessage>(
    db
      .insert(messagesTable)
      .values({
        id: messageId,
        authorId: BigInt(user.id),
        nonce: nonce ? BigInt(nonce) : undefined,
        channelId: BigInt(channel.id),
        spaceId: channel.spaceId ? BigInt(channel.spaceId) : undefined,
        content: sanitizedContent,
        embeds,
        codedLinks: hydratedCodedLinks,
        attachments,
        repliedToId: repliedTo ? BigInt(repliedTo.id) : undefined,
        expressionIds: validatedStickerIds,
        interaction: input.interaction,
        authorizingIntegrationOwners: input.authorizingIntegrationOwners,
        components,
        type: repliedTo ? MessageType.Reply : MessageType.Default,
      })
      .returning()
      .then((r) => r[0]),
  );

  if (!newMessage)
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Failed to create message",
    );

  const mentionSource = sanitizedContent
    ? maskMarkdownEscapesAndCode(sanitizedContent)
    : null;

  const userMentionMatches: { type: MentionType; id: string }[] = (
    mentionSource?.match(/<@(\d+)>/g) ?? []
  )
    .map((m) => m.replace(/<@|>/g, ""))
    .filter((id) => id !== user.id)
    .map((id) => ({
      type: "user",
      id: id,
    }));

  const roleMentionMatches: { type: MentionType; id: string }[] = (
    (!installingUserId && mentionSource?.match(/<@&(\d+)>/g)) ||
    []
  )
    .map((m) => m.replace(/<@&|>/g, ""))
    .filter((id) => id !== user.id)
    .map((id) => ({
      type: "role",
      id: id,
    }));

  const everyoneMentions: { type: MentionType; id: string }[] =
    canMentionEveryone && mentionSource?.includes("@everyone")
      ? [{ type: "everyone", id: "0" }]
      : [];
  const hereMentions: { type: MentionType; id: string }[] =
    canMentionEveryone && mentionSource?.includes("@here")
      ? [{ type: "here", id: "0" }]
      : [];

  const uniqueMentions = [
    ...new Map(
      [
        ...userMentionMatches,
        ...roleMentionMatches,
        ...everyoneMentions,
        ...hereMentions,
      ].map((m) => [`${m.type}:${m.id.toString()}`, m]),
    ).values(),
  ];

  if (mentionReply && repliedTo && repliedTo.authorId !== user.id) {
    const replyAuthorMention = {
      type: "user" as MentionType,
      id: repliedTo.authorId.toString(),
    };
    if (
      !uniqueMentions.some(
        (m) => m.type === "user" && m.id === replyAuthorMention.id,
      )
    ) {
      uniqueMentions.push(replyAuthorMention);
    }
  }

  const message = {
    ...newMessage,
    mentions: uniqueMentions,
    channel: channel,
    author: toPublicUser(user),
    space: channel.spaceId ? await getSpace(channel.spaceId) : null,
    expressions: await resolveExpressions(
      newMessage.content ?? "",
      newMessage.expressionIds,
    ),
    expressionIds: (newMessage.expressionIds ?? []).map((id) => id.toString()),
    attachments,
    reactions: [],
    repliedTo,
  };

  const addLinkPreviews = async (sent: typeof message, content: string) => {
    const linkEmbeds = await screenEmbeds(
      await buildEmbeds(content),
      isNsfwTarget,
    );
    if (linkEmbeds.length === 0) return;

    const embedsWithPreviews = [...linkEmbeds, ...embeds];
    const [updated] = await db
      .update(messagesTable)
      .set({ embeds: embedsWithPreviews })
      .where(
        and(
          eq(messagesTable.id, BigInt(sent.id)),
          eq(messagesTable.content, content),
        ),
      )
      .returning({ id: messagesTable.id });
    if (!updated) return;

    const withPreviews = { ...sent, embeds: embedsWithPreviews };
    await Promise.all([
      emitEvent({
        event: "MessageUpdate",
        channel_id: channel.id,
        data: withPreviews,
      }),
      setCache("message", sent.id, withPreviews),
      invalidateCache("messages", channel.id),
    ]);
  };

  fireAndForgetAll([
    {
      label: "event:MessageCreate",
      run: async () => {
        await emitEvent({
          event: "MessageCreate",
          channel_id: channel.id,
          data: message,
        });
        if (linkPreviewContent)
          await addLinkPreviews(message, linkPreviewContent);
      },
    },
    {
      label: "channel:lastMessageId",
      run: () => setChannelLastMessageId(channel.id, message.id),
    },
    ...(channel.spaceId
      ? [
          {
            label: "expressions:countTop",
            run: async () => {
              const spaceId = channel.spaceId!;
              await Promise.all([
                countSpaceEmojiUses(
                  spaceId,
                  emojiKeysInContent(message.content),
                ),
                countSpaceStickerUses(spaceId, message.expressionIds ?? []),
              ]);
            },
          },
          {
            label: "guide:chatTodos",
            run: () =>
              completeChatGuideTodos(channel.spaceId!, channel.id, user.id),
          },
        ]
      : []),
    ...(isThreadChannelType(channel.type)
      ? [
          {
            label: "thread:recordMessage",
            run: async () => {
              await recordThreadMessage(channel, permissionUserId);
              await addMentionedThreadMembers(
                channel,
                permissionUserId,
                userMentionMatches.map((mention) => String(mention.id)),
              );
            },
          },
        ]
      : []),
    {
      label: "readState:mentions",
      run: async () => {
        if (uniqueMentions.length > 0) {
          const mentionContext = {
            messageId: BigInt(newMessage.id),
            channelId: BigInt(channel.id),
            spaceId: channel.spaceId ? BigInt(channel.spaceId) : null,
            authorId: BigInt(user.id),
          };

          const mentionRows = uniqueMentions.flatMap(
            (mention): (typeof messageMentionsTable.$inferInsert)[] => {
              if (mention.type === "here") return [];

              if (mention.type === "everyone") {
                if (!channel.spaceId) return [];
                return [
                  {
                    ...mentionContext,
                    targetId: BigInt(channel.spaceId),
                    type: mention.type,
                  },
                ];
              }

              const targetId = BigInt(mention.id);
              if (targetId > MAX_POSTGRES_BIGINT) return [];
              return [{ ...mentionContext, targetId, type: mention.type }];
            },
          );

          await db.transaction(async (transaction) => {
            await transaction
              .update(messagesTable)
              .set({ mentions: uniqueMentions })
              .where(eq(messagesTable.id, BigInt(newMessage.id)));

            if (mentionRows.length > 0)
              await transaction
                .insert(messageMentionsTable)
                .values(mentionRows)
                .onConflictDoNothing();
          });

          const userMentionIds = userMentionMatches.map((m) => m.id.toString());
          const roleMentionIds = roleMentionMatches.map((m) => m.id.toString());

          const membersToNotify = [...userMentionIds];

          if (everyoneMentions.length > 0 && channel.spaceId) {
            const allMembers = await db
              .select({
                userId: spaceMembersTable.userId,
              })
              .from(spaceMembersTable)
              .where(eq(spaceMembersTable.spaceId, BigInt(channel.spaceId)));

            membersToNotify.push(
              ...allMembers
                .map((member) => member.userId.toString())
                .filter((memberId) => memberId !== user.id),
            );
          }

          if (hereMentions.length > 0 && channel.spaceId) {
            const allMembers = await db
              .select({
                userId: spaceMembersTable.userId,
              })
              .from(spaceMembersTable)
              .where(eq(spaceMembersTable.spaceId, BigInt(channel.spaceId)));

            const memberIds = allMembers
              .map((m) => m.userId.toString())
              .filter((id) => id !== user.id);

            const presences = await PresenceService.getMany(memberIds);

            const onlineMemberIds = memberIds.filter(
              (memberId) => !unavailableLike(presences.get(memberId) ?? null),
            );

            membersToNotify.push(...onlineMemberIds);
          }

          const uniqueMembers = Array.from(new Set(membersToNotify));
          const directMentionIds = new Set(userMentionIds);
          let roleMemberIds: string[] = [];
          if (roleMentionIds.length > 0 && channel.spaceId) {
            const roleMembers = await db
              .select({ userId: spaceMemberRolesTable.userId })
              .from(spaceMemberRolesTable)
              .where(
                and(
                  eq(spaceMemberRolesTable.spaceId, BigInt(channel.spaceId)),
                  sql`${spaceMemberRolesTable.roleId} = ANY(${bigintArray(roleMentionIds)})`,
                ),
              );
            roleMemberIds = roleMembers
              .map((row) => row.userId.toString())
              .filter((id) => id !== user.id);
          }
          const candidateIds = Array.from(
            new Set([...uniqueMembers, ...roleMemberIds]),
          );
          const roleMemberIdSet = new Set(roleMemberIds);
          const notificationsByUser = await resolveChannelNotificationsForUsers(
            candidateIds,
            channel.id,
            channel.spaceId,
            channel,
          );
          const notifiedIds: string[] = [];

          for (const memberId of candidateIds) {
            const ctx = {
              isDirectMention: directMentionIds.has(memberId),
              isRoleMention:
                roleMemberIdSet.has(memberId) &&
                !directMentionIds.has(memberId),
              isEveryoneMention: everyoneMentions.length > 0,
              isHereMention: hereMentions.length > 0,
              isRegularMessage: false,
            };
            const resolved = notificationsByUser.get(memberId);
            if (
              resolved &&
              (!resolved.hidden || ctx.isDirectMention) &&
              shouldIncrementMentionCount(
                resolved.level,
                ctx,
                resolved.suppress,
              )
            ) {
              notifiedIds.push(memberId);
            }
          }

          const filteredMembers = await filterMessageRecipients(
            channel,
            user.id,
            notifiedIds,
          );

          if (filteredMembers.length > 0) {
            await incrementMentionCounts(
              channel.id,
              filteredMembers,
              undefined,
              newMessage.id,
            );
          }
        }
      },
    },
    {
      label: "event:ChannelUpdate",
      run: () => {
        const updatedChannel = {
          ...channel,
          lastMessageId: message.id,
          lastMessage: message,
        };

        emitEvent({
          event: "ChannelUpdate",
          channel_id: channel.id,
          data: updatedChannel,
        });
      },
    },
    {
      label: "cache:set:message",
      run: () => setCache("message", message.id, message),
    },
    {
      label: "cache:invalidate:messages",
      run: () => invalidateCache("messages", channel.id),
    },
    {
      label: "push:message",
      run: () =>
        sendMessagePushNotifications({
          message,
          channel: {
            id: channel.id,
            type: channel.type,
            spaceId: channel.spaceId,
          },
          authorId: user.id,
          authorName: user.globalName ?? user.username,
          authorAvatar: {
            id: user.id,
            avatar: user.avatar,
            defaultAvatar: user.defaultAvatar,
          },
          userMentionIds: userMentionMatches.map((mention) =>
            mention.id.toString(),
          ),
          roleMentionIds: roleMentionMatches.map((mention) =>
            mention.id.toString(),
          ),
          everyoneMentioned: everyoneMentions.length > 0,
          hereMentioned: hereMentions.length > 0,
        }),
    },
  ]);

  fireAndForgetAll([
    {
      label: "dm:reopen",
      run: async () => {
        if (
          channel.type === ChannelType.DM ||
          channel.type === ChannelType.GroupDM
        ) {
          const closedRecipients = await db
            .select()
            .from(channelRecipientsTable)
            .where(
              and(
                eq(channelRecipientsTable.channelId, BigInt(channel.id)),
                eq(channelRecipientsTable.closed, true),
                ne(channelRecipientsTable.userId, BigInt(permissionUserId)),
              ),
            );

          if (closedRecipients.length > 0) {
            await db
              .update(channelRecipientsTable)
              .set({ closed: false })
              .where(
                and(
                  eq(channelRecipientsTable.channelId, BigInt(channel.id)),
                  eq(channelRecipientsTable.closed, true),
                  ne(channelRecipientsTable.userId, BigInt(permissionUserId)),
                ),
              );

            fireAndForgetAll(
              closedRecipients.map((r) => ({
                label: `event:ChannelCreate:${r.userId}`,
                run: () => {
                  emitEvent({
                    event: "ChannelCreate",
                    user_id: r.userId.toString(),
                    data: channel,
                  });
                },
              })),
            );
          }
        }
      },
    },
  ]);

  return { message, created: true };
}
