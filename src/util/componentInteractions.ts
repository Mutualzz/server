import { db, messagesTable } from "@mutualzz/database";
import {
  HttpException,
  HttpStatusCode,
  InteractionType,
  ComponentType,
  ApplicationIntegrationType,
  type AuthorizingIntegrationOwners,
  type APIActionButton,
  type APIComponentInteractionData,
  type APIComponentRow,
  type APIDatePicker,
  type APIEmojiPicker,
  type APIMenu,
  type APIMessageComponent,
  type APIOverflowActionItem,
  type APIOverflowItem,
  type APIPrivateUser,
} from "@mutualzz/types";
import { and, eq } from "drizzle-orm";
import { findEphemeralReply } from "./interactionReplies";
import { requireNotRestricted } from "./permissions/restriction";
import type { CommandPlace } from "./commandOptions";
import { requireChannelAccess } from "./permissions/channelAccess";
import { canUseAppIn, type InstalledApp } from "./installedApp";
import { startInteraction } from "./interactions";
import { checkMenuValues } from "./menuValues";
import { checkPickedDate, checkPickedEmoji } from "./pickerValues";

interface ComponentMessage {
  applicationId: string;
  authorizingIntegrationOwners?: AuthorizingIntegrationOwners | null;
  components: APIComponentRow[];
}

const findMessage = async (
  channelId: string,
  messageId: string,
  userId: string,
): Promise<ComponentMessage | null> => {
  const message = await db.query.messagesTable.findFirst({
    columns: {
      authorId: true,
      components: true,
      authorizingIntegrationOwners: true,
    },
    where: and(
      eq(messagesTable.id, BigInt(messageId)),
      eq(messagesTable.channelId, BigInt(channelId)),
    ),
  });

  if (message?.authorId)
    return {
      applicationId: message.authorId.toString(),
      components: message.components,
      authorizingIntegrationOwners: message.authorizingIntegrationOwners,
    };

  const reply = await findEphemeralReply(messageId, userId);
  return reply?.channelId === channelId ? reply : null;
};

type UsableComponent =
  | APIActionButton
  | APIOverflowActionItem
  | APIMenu
  | APIDatePicker
  | APIEmojiPicker;

const listUsableComponents = (components: APIComponentRow[]) =>
  components
    .flat()
    .flatMap((component): (APIMessageComponent | APIOverflowItem)[] =>
      component.type === ComponentType.OverflowMenu
        ? component.groups.flatMap(({ items }) => items)
        : [component],
    )
    .filter(
      (component): component is UsableComponent => "customId" in component,
    );

const requireUsableComponent = (
  components: APIComponentRow[],
  customId: string,
) => {
  const component = listUsableComponents(components).find(
    (entry) => entry.customId === customId,
  );

  if (!component)
    throw new HttpException(HttpStatusCode.NotFound, "Component not found");
  if (component.disabled)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This component is disabled",
    );

  return component;
};

const requireOneValue = (values: string[]) => {
  if (values.length !== 1)
    throw new HttpException(HttpStatusCode.BadRequest, "Pick exactly 1");
  return values[0];
};

const readPickedValue = async (
  component: UsableComponent,
  values: string[] | undefined,
  place: CommandPlace,
) => {
  switch (component.type) {
    case ComponentType.Button:
    case ComponentType.OverflowItem:
      if (values)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Buttons don't have values",
        );
      return { type: component.type };
    case ComponentType.DatePicker:
      return {
        type: component.type,
        value: checkPickedDate(component, requireOneValue(values ?? [])),
      };
    case ComponentType.EmojiPicker:
      return {
        type: component.type,
        emoji: await checkPickedEmoji(requireOneValue(values ?? []), place),
      };
    default:
      return checkMenuValues(component, values ?? [], place);
  }
};

interface ComponentInteractionInput {
  user: APIPrivateUser;
  channelId: string;
  messageId: string;
  customId: string;
  values?: string[];
}

export const interactWithComponent = async ({
  user,
  channelId,
  messageId,
  customId,
  values,
}: ComponentInteractionInput) => {
  requireNotRestricted(user);

  const { space } = await requireChannelAccess({
    channelId,
    userId: user.id,
    needed: ["ViewChannel"],
  });

  const message = await findMessage(channelId, messageId, user.id);
  const spaceId = space ? String(space.id) : null;
  const authorizingIntegrationOwners =
    message?.authorizingIntegrationOwners ??
    (spaceId && { [ApplicationIntegrationType.SpaceInstall]: spaceId });
  const app: InstalledApp | null =
    message && authorizingIntegrationOwners
      ? {
          applicationId: message.applicationId,
          spaceId,
          authorizingIntegrationOwners,
        }
      : null;
  if (!message || !app || !(await canUseAppIn(app, channelId)))
    throw new HttpException(HttpStatusCode.NotFound, "Message not found");

  const component = requireUsableComponent(message.components, customId);
  const picked = await readPickedValue(component, values, {
    spaceId,
    channelId,
    userId: user.id,
  });
  const data: APIComponentInteractionData = { ...picked, customId, messageId };

  return startInteraction({
    userId: user.id,
    ...app,
    channelId,
    source: {
      type: InteractionType.Component,
      component: data,
    },
  });
};
