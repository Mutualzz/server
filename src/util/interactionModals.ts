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
import { enforceAutoMod } from "./automod/enforce";
import {
  canUseAppIn,
  getPermissionUserId,
  type InstalledApp,
} from "./installedApp";
import { createFileFolder } from "./interactionFiles";
import { markAnswered, openUnansweredInteraction } from "./interactionReplies";
import { INTERACTION_TTL_SECONDS, startInteraction } from "./interactions";
import { uploadMessageAttachments } from "./messages/attachments";
import { resolveEmojisIn } from "./messages/componentEmojis";
import { modalText } from "./messages/componentText";
import { addModalFiles, checkModalValues } from "./modalValues";
import { requireChannelAccess } from "./permissions/channelAccess";
import { requireNotRestricted } from "./permissions/restriction";
import { emitEvent } from "./RabbitMQ";
import { redis } from "./Redis";

interface OpenModal extends InstalledApp {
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

  const {
    id,
    applicationId,
    spaceId,
    channelId,
    userId,
    messageId,
    authorizingIntegrationOwners,
  } = interaction;
  const permissionUserId = getPermissionUserId(interaction);
  const { channel } = await requireChannelAccess({
    channelId,
    userId: permissionUserId,
    needed: ["ViewChannel"],
  });
  if (spaceId)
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
        resolveEmojisIn(field, { channelId, userId: bot.id, permissionUserId }),
      ),
    ),
  };

  const stored: OpenModal = {
    applicationId,
    spaceId,
    channelId,
    userId,
    messageId,
    authorizingIntegrationOwners,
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

  const {
    applicationId,
    spaceId,
    channelId,
    messageId,
    authorizingIntegrationOwners,
    modal,
  } = openedModal;
  await requireChannelAccess({
    channelId,
    userId: user.id,
    needed: ["ViewChannel"],
  });
  if (!(await canUseAppIn(openedModal, channelId)))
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
      authorizingIntegrationOwners,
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
