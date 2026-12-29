import {
  type APIModal,
  type APIModalAnswer,
  type APIModalValue,
  type APIPrivateUser,
  type GatewayInteractionModalCreatePayload,
  HttpException,
  HttpStatusCode,
  InteractionType,
} from "@mutualzz/types";
import { canBotViewChannel } from "./applicationCommands";
import { enforceAutoMod } from "./automod/enforce";
import { createFileFolder } from "./interactionFiles";
import { markAnswered, openUnansweredInteraction } from "./interactionReplies";
import { INTERACTION_TTL_SECONDS, startInteraction } from "./interactions";
import { uploadMessageAttachments } from "./messages/attachments";
import { resolveEmojisIn } from "./messages/componentEmojis";
import { modalText } from "./messages/componentText";
import { addModalFiles, checkModalValues } from "./modalValues";
import { requireChannelPermissions } from "./permissions/channel";
import { requireNotRestricted } from "./permissions/restriction";
import { emitEvent } from "./RabbitMQ";
import { redis } from "./Redis";

interface OpenModal {
  applicationId: string;
  spaceId: string;
  channelId: string;
  userId: string;
  messageId?: string;
  modal: APIModal;
}

const modalKey = (interactionId: string) =>
  `interactions:modals:${interactionId}`;

const saveOpenModal = (interactionId: string, openedModal: OpenModal) =>
  redis.set(
    modalKey(interactionId),
    JSON.stringify(openedModal),
    "EX",
    INTERACTION_TTL_SECONDS,
  );

export const openModal = async (
  token: string,
  bot: APIPrivateUser,
  sentModal: APIModal,
) => {
  const interaction = await openUnansweredInteraction(token, bot);
  if (interaction.type === InteractionType.Modal)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "A modal can't open another modal",
    );

  const { id, applicationId, spaceId, channelId, userId, messageId } =
    interaction;
  const { channel } = await requireChannelPermissions({
    channelId,
    userId: bot.id,
    needed: ["ViewChannel"],
  });
  await enforceAutoMod({
    spaceId,
    author: bot,
    source: "message",
    content: modalText(sentModal),
    channelId,
    parentChannelId: channel.parentId ?? null,
  });

  const modal: APIModal = {
    ...sentModal,
    fields: await Promise.all(
      sentModal.fields.map((field) =>
        resolveEmojisIn(field, { channelId, userId: bot.id }),
      ),
    ),
  };

  const stored: OpenModal = {
    applicationId,
    spaceId,
    channelId,
    userId,
    messageId,
    modal,
  };
  await saveOpenModal(id, stored);
  await markAnswered(token, interaction);

  const payload: GatewayInteractionModalCreatePayload = {
    id,
    applicationId,
    channelId,
    modal,
  };
  await emitEvent({
    event: "InteractionModalCreate",
    user_id: userId,
    data: payload,
  });
};

const keepModalFiles = async (
  values: APIModalValue[],
  filesByField: Express.Multer.File[][],
) => {
  if (!filesByField.some((files) => files.length > 0)) return values;

  const folderId = await createFileFolder();
  return addModalFiles(values, filesByField, (files) =>
    uploadMessageAttachments(folderId, files, []),
  );
};

export const submitModal = async (
  user: APIPrivateUser,
  interactionId: string,
  answers: APIModalAnswer[],
  filesByField: Express.Multer.File[][] = [],
) => {
  requireNotRestricted(user);

  const stored = await redis.get(modalKey(interactionId));
  const openedModal: OpenModal | null = stored && JSON.parse(stored);
  if (openedModal?.userId !== user.id)
    throw new HttpException(HttpStatusCode.NotFound, "Modal not found");

  const { applicationId, spaceId, channelId, messageId, modal } = openedModal;
  await requireChannelPermissions({
    channelId,
    userId: user.id,
    needed: ["ViewChannel"],
  });
  if (!(await canBotViewChannel(applicationId, channelId)))
    throw new HttpException(HttpStatusCode.NotFound, "Modal not found");

  const checkedValues = await checkModalValues(
    modal.fields,
    answers,
    filesByField,
    { spaceId, channelId, userId: user.id },
  );

  const isFirstSubmit = (await redis.del(modalKey(interactionId))) === 1;
  if (!isFirstSubmit)
    throw new HttpException(HttpStatusCode.NotFound, "Modal not found");

  try {
    const values = await keepModalFiles(checkedValues, filesByField);
    return await startInteraction({
      userId: user.id,
      applicationId,
      spaceId,
      channelId,
      source: {
        type: InteractionType.Modal,
        modal: { customId: modal.customId, messageId, values },
      },
    });
  } catch (error) {
    await saveOpenModal(interactionId, openedModal);
    throw error;
  }
};
