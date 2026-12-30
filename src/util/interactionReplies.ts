import { BitField, messageFlags } from "@mutualzz/bitfield";
import {
  type APIComponentRow,
  type APIMessage,
  type APIMessageInteraction,
  type APIPrivateUser,
  getInstallingUserId,
  type GatewayInteractionSuccessPayload,
  type GatewayInteractionDeferredPayload,
  HttpException,
  HttpStatusCode,
  InteractionType,
  MAX_USER_APP_FOLLOW_UPS,
  MessageType,
} from "@mutualzz/types";
import { enforceAutoMod } from "./automod/enforce";
import { sanitizeContent } from "./Common";
import { getChannel, getUser, resolveExpressions } from "./Helpers";
import {
  canReplyPublicly,
  getPermissionUserId,
  type InstalledApp,
  isStillInstalled,
} from "./installedApp";
import {
  INTERACTION_TTL_SECONDS,
  interactionKey,
  type StoredInteraction,
} from "./interactions";
import { resolveComponentEmojis } from "./messages/componentEmojis";
import { withComponentText } from "./messages/componentText";
import { createMessage } from "./messages/createMessage";
import { editMessage } from "./messages/editMessage";
import { removeMessage } from "./messages/removeMessage";
import { requireChannelAccess } from "./permissions/channelAccess";
import { emitEvent } from "./RabbitMQ";
import { redis } from "./Redis";
import { Snowflake } from "./Snowflake";

export const FIRST_ANSWER_MS = 3000;

interface EphemeralReply extends InstalledApp {
  id: string;
  channelId: string;
  userId: string;
  createdAt: string;
  content: string;
  components: APIComponentRow[];
  interaction?: APIMessageInteraction;
}

interface MessageChanges {
  content?: string;
  components?: APIComponentRow[];
}

const DEFERRED = "deferred";
const ANSWERED = "answered";

const answeredKey = (token: string) => `${interactionKey(token)}:answered`;
const replyCountKey = (token: string) => `${interactionKey(token)}:replyCount`;
const publicRepliesKey = (token: string) =>
  `${interactionKey(token)}:publicReplies`;
const replyKey = (messageId: string) => `interactions:replies:${messageId}`;

export const FIRST_ANSWER_ERROR =
  "The first answer has to be sent within 3 seconds";

export const loadInteraction = async (
  token: string,
  bot: APIPrivateUser,
): Promise<StoredInteraction> => {
  const stored = await redis.get(interactionKey(token));
  const interaction: StoredInteraction | null = stored && JSON.parse(stored);

  if (
    interaction?.applicationId !== bot.id ||
    !(await isStillInstalled(interaction))
  )
    throw new HttpException(HttpStatusCode.NotFound, "Interaction not found");

  return interaction;
};

const openInteraction = async (token: string, bot: APIPrivateUser) => {
  const interaction = await loadInteraction(token, bot);
  if (interaction.type === InteractionType.Autocomplete)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This interaction can only be answered with choices",
    );

  const isAnswered = (await redis.exists(answeredKey(token))) === 1;

  if (!isAnswered && Date.now() - interaction.createdAt > FIRST_ANSWER_MS)
    throw new HttpException(HttpStatusCode.BadRequest, FIRST_ANSWER_ERROR);

  return { interaction, isAnswered };
};

export const openUnansweredInteraction = async (
  token: string,
  bot: APIPrivateUser,
) => {
  const { interaction, isAnswered } = await openInteraction(token, bot);
  if (isAnswered)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This interaction was already answered",
    );

  return interaction;
};

const requireSourceMessage = ({ messageId }: StoredInteraction) => {
  if (!messageId)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This interaction didn't come from a message",
    );

  return messageId;
};

export const markAnswered = async (
  token: string,
  interaction: StoredInteraction,
) => {
  const previous = await redis.set(
    answeredKey(token),
    ANSWERED,
    "EX",
    INTERACTION_TTL_SECONDS,
    "GET",
  );
  await redis.set(replyCountKey(token), 1, "EX", INTERACTION_TTL_SECONDS, "NX");
  if (previous === ANSWERED || interaction.type === InteractionType.Command)
    return;

  const payload: GatewayInteractionSuccessPayload = { id: interaction.id };
  await emitEvent({
    event: "InteractionSuccess",
    user_id: interaction.userId,
    data: payload,
  });
};

const withinReplyLimit = async <Result>(
  token: string,
  interaction: StoredInteraction,
  send: () => Promise<Result>,
): Promise<Result> => {
  const key = replyCountKey(token);
  const replyCount = await redis.incr(key);
  await redis.expire(key, INTERACTION_TTL_SECONDS);

  try {
    if (
      getInstallingUserId(interaction.authorizingIntegrationOwners) &&
      replyCount > 1 + MAX_USER_APP_FOLLOW_UPS
    )
      throw new HttpException(
        HttpStatusCode.BadRequest,
        `You can send up to ${MAX_USER_APP_FOLLOW_UPS} more replies after the first answer`,
      );

    return await send();
  } catch (error) {
    await redis.decr(key);
    throw error;
  }
};

const rememberPublicReply = async (token: string, messageId: string) => {
  const key = publicRepliesKey(token);
  await redis.sadd(key, messageId);
  await redis.expire(key, INTERACTION_TTL_SECONDS);
};

const requirePublicReply = async (
  token: string,
  bot: APIPrivateUser,
  messageId: string,
) => {
  const interaction = await loadInteraction(token, bot);
  if (!(await redis.sismember(publicRepliesKey(token), messageId)))
    throw new HttpException(HttpStatusCode.NotFound, "Reply not found");

  return interaction;
};

const toMessageInteraction = ({
  id,
  userId,
  commandName,
  commandType,
}: StoredInteraction): APIMessageInteraction | undefined =>
  commandName ? { id, userId, commandName, commandType } : undefined;

const userInstallOwners = ({ authorizingIntegrationOwners }: InstalledApp) =>
  getInstallingUserId(authorizingIntegrationOwners)
    ? authorizingIntegrationOwners
    : undefined;

const hidePlace = (app: InstalledApp, message: APIMessage): APIMessage =>
  userInstallOwners(app)
    ? { ...message, channel: undefined, space: undefined }
    : message;

const publishEphemeralReply = async (
  bot: APIPrivateUser,
  reply: EphemeralReply,
  edited: boolean,
): Promise<APIMessage> => {
  const { channel, permissions } = await requireChannelAccess({
    channelId: reply.channelId,
    userId: getPermissionUserId(reply),
    needed: ["ViewChannel"],
  });

  if (reply.spaceId)
    await enforceAutoMod({
      spaceId: reply.spaceId,
      author: bot,
      source: "message",
      content: withComponentText(reply.content, reply.components),
      channelId: channel.id,
      parentChannelId: channel.parentId ?? null,
    });

  const content = await sanitizeContent(
    reply.content,
    channel,
    bot.id,
    permissions.has("UseExternalEmojis"),
  );

  const message: APIMessage = {
    id: reply.id,
    type: MessageType.Default,
    flags: messageFlags.Ephemeral,
    channelId: reply.channelId,
    spaceId: reply.spaceId,
    authorId: bot.id,
    author: await getUser(bot.id),
    content,
    components: reply.components,
    embeds: [],
    attachments: [],
    expressions: await resolveExpressions(content),
    interaction: reply.interaction,
    authorizingIntegrationOwners: userInstallOwners(reply),
    createdAt: new Date(reply.createdAt),
    updatedAt: new Date(),
    edited,
  };

  await redis.set(
    replyKey(reply.id),
    JSON.stringify(reply),
    "EX",
    INTERACTION_TTL_SECONDS,
  );
  await emitEvent({
    event: edited ? "MessageUpdate" : "MessageCreate",
    user_id: reply.userId,
    data: message,
  });

  return message;
};

export const findEphemeralReply = async (messageId: string, userId: string) => {
  const stored = await redis.get(replyKey(messageId));
  const reply: EphemeralReply | null = stored && JSON.parse(stored);

  return reply?.userId === userId ? reply : null;
};

const changeEphemeralReply = async (
  bot: APIPrivateUser,
  reply: EphemeralReply,
  { content, components }: MessageChanges,
) =>
  publishEphemeralReply(
    bot,
    {
      ...reply,
      content: content ?? reply.content,
      components: components
        ? await resolveComponentEmojis(components, {
            channelId: reply.channelId,
            userId: bot.id,
            permissionUserId: getPermissionUserId(reply),
          })
        : reply.components,
    },
    true,
  );

export const deferReply = async (token: string, bot: APIPrivateUser) => {
  const interaction = await openUnansweredInteraction(token, bot);
  await redis.set(
    answeredKey(token),
    DEFERRED,
    "EX",
    INTERACTION_TTL_SECONDS,
    "NX",
  );

  const payload: GatewayInteractionDeferredPayload = {
    id: interaction.id,
    applicationId: interaction.applicationId,
    channelId: interaction.channelId,
  };
  await emitEvent({
    event: "InteractionDeferred",
    user_id: interaction.userId,
    data: payload,
  });
};

export const acknowledgeInteraction = async (
  token: string,
  bot: APIPrivateUser,
) => {
  const interaction = await openUnansweredInteraction(token, bot);
  if (interaction.type === InteractionType.Command)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "A command needs a visible answer",
    );

  await markAnswered(token, interaction);
};

const editPublicMessage = async (
  interaction: StoredInteraction,
  bot: APIPrivateUser,
  messageId: string,
  changes: MessageChanges,
) => {
  if (!(await canReplyPublicly(interaction, interaction.channelId)))
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "Your app can't post in this channel",
    );

  return editMessage({
    author: bot,
    permissionUserId: getPermissionUserId(interaction),
    channelId: interaction.channelId,
    messageId,
    ...changes,
  });
};

export const sendReply = async (
  token: string,
  bot: APIPrivateUser,
  {
    content,
    flags,
    components,
  }: { content: string; flags: string; components: APIComponentRow[] },
) => {
  const { interaction } = await openInteraction(token, bot);
  const isEphemeral =
    BitField.fromString(messageFlags, flags).has("Ephemeral") ||
    !(await canReplyPublicly(interaction, interaction.channelId));
  const messageInteraction = toMessageInteraction(interaction);

  const sendEphemeral = async () =>
    publishEphemeralReply(
      bot,
      {
        id: Snowflake.generate(),
        applicationId: interaction.applicationId,
        spaceId: interaction.spaceId,
        channelId: interaction.channelId,
        userId: interaction.userId,
        createdAt: new Date().toISOString(),
        content,
        components: await resolveComponentEmojis(components, {
          channelId: interaction.channelId,
          userId: bot.id,
          permissionUserId: getPermissionUserId(interaction),
        }),
        interaction: messageInteraction,
        authorizingIntegrationOwners: interaction.authorizingIntegrationOwners,
      },
      false,
    );

  const sendPublic = async () => {
    const { message } = await createMessage({
      author: bot,
      channelId: interaction.channelId,
      content,
      skipSlowmode: true,
      interaction: messageInteraction,
      authorizingIntegrationOwners: userInstallOwners(interaction),
      components,
    });
    await rememberPublicReply(token, message.id);
    return message;
  };

  const message = await withinReplyLimit(
    token,
    interaction,
    isEphemeral ? sendEphemeral : sendPublic,
  );

  await markAnswered(token, interaction);
  return hidePlace(interaction, message);
};

const findOwnEphemeralReply = async (
  token: string,
  bot: APIPrivateUser,
  messageId: string,
) => {
  const interaction = await loadInteraction(token, bot);
  const reply = await findEphemeralReply(messageId, interaction.userId);
  return reply?.applicationId === bot.id ? reply : null;
};

export const editReply = async (
  token: string,
  bot: APIPrivateUser,
  messageId: string,
  changes: MessageChanges,
) => {
  const ephemeralReply = await findOwnEphemeralReply(token, bot, messageId);
  if (ephemeralReply) return changeEphemeralReply(bot, ephemeralReply, changes);

  const interaction = await requirePublicReply(token, bot, messageId);
  return hidePlace(
    interaction,
    await editPublicMessage(interaction, bot, messageId, changes),
  );
};

export const deleteReply = async (
  token: string,
  bot: APIPrivateUser,
  messageId: string,
) => {
  const ephemeralReply = await findOwnEphemeralReply(token, bot, messageId);
  if (ephemeralReply) {
    await redis.del(replyKey(messageId));
    await emitEvent({
      event: "MessageDelete",
      user_id: ephemeralReply.userId,
      data: { id: messageId, channelId: ephemeralReply.channelId },
    });
    return;
  }

  const interaction = await requirePublicReply(token, bot, messageId);
  const channel = await getChannel(interaction.channelId);
  if (!channel || !(await removeMessage(channel, messageId)))
    throw new HttpException(HttpStatusCode.NotFound, "Reply not found");
};

export const updateSourceMessage = async (
  token: string,
  bot: APIPrivateUser,
  changes: MessageChanges,
) => {
  const { interaction } = await openInteraction(token, bot);
  const messageId = requireSourceMessage(interaction);

  const reply = await findEphemeralReply(messageId, interaction.userId);
  const message = reply
    ? await changeEphemeralReply(bot, reply, changes)
    : await editPublicMessage(interaction, bot, messageId, changes);

  await markAnswered(token, interaction);
  return hidePlace(interaction, message);
};
