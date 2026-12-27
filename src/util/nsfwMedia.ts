import type { APIAttachment, APIMessageEmbed } from "@mutualzz/types";

export interface MessageMedia {
  authorId?: string | null;
  attachments?: APIAttachment[] | null;
  embeds?: APIMessageEmbed[] | null;
}

type WithReply<Message> = Message & { repliedTo?: MessageMedia | null };

const withoutUrls = ({
  original: _original,
  ...attachment
}: APIAttachment): APIAttachment => ({ ...attachment, url: "" });

export const hasNsfwMedia = (message: MessageMedia) =>
  !!message.attachments?.some(
    (attachment) => attachment.nsfw || attachment.nsfwStatus === "review",
  ) || !!message.embeds?.some((embed) => embed.nsfw);

export const hasHeldMedia = (message: MessageMedia) =>
  !!message.attachments?.some(
    (attachment) => attachment.nsfwStatus === "pending",
  );

const needsMediaCheck = (message: MessageMedia) =>
  hasNsfwMedia(message) || hasHeldMedia(message);

export const messagesNeedMediaCheck = (messages: WithReply<MessageMedia>[]) =>
  messages.some(
    (message) =>
      needsMediaCheck(message) ||
      (!!message.repliedTo && needsMediaCheck(message.repliedTo)),
  );

export const messagesHaveNsfwMedia = (messages: WithReply<MessageMedia>[]) =>
  messages.some(
    (message) =>
      hasNsfwMedia(message) ||
      (!!message.repliedTo && hasNsfwMedia(message.repliedTo)),
  );

const withoutRestrictedMedia = <Message extends MessageMedia>(
  message: Message,
  viewerId: string,
  canSeeNsfw: boolean,
): Message => {
  if (String(message.authorId) === viewerId) return message;

  const hidesNsfw = !canSeeNsfw && hasNsfwMedia(message);
  if (!hidesNsfw && !hasHeldMedia(message)) return message;

  return {
    ...message,
    attachments: message.attachments
      ?.filter((attachment) => !(hidesNsfw && attachment.nsfw))
      .map((attachment) =>
        attachment.nsfwStatus === "pending" ||
        (hidesNsfw && attachment.nsfwStatus === "review")
          ? withoutUrls(attachment)
          : attachment,
      ),
    embeds: hidesNsfw
      ? message.embeds?.filter((embed) => !embed.nsfw)
      : message.embeds,
  };
};

export const stripNsfwMessageMedia = <Message extends WithReply<MessageMedia>>(
  message: Message,
  viewerId: string,
  canSeeNsfw = false,
): Message => {
  const stripped = withoutRestrictedMedia(message, viewerId, canSeeNsfw);
  if (!stripped.repliedTo) return stripped;
  return {
    ...stripped,
    repliedTo: withoutRestrictedMedia(stripped.repliedTo, viewerId, canSeeNsfw),
  };
};
