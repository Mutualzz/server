import { db, messagesTable } from "@mutualzz/database";
import {
  type APIMessage,
  type APIUser,
  HttpException,
  HttpStatusCode,
  MessageType,
} from "@mutualzz/types";
import { and, eq, inArray } from "drizzle-orm";
import { type CommandPlace, isInPlace } from "./commandOptions";
import { getUser, publicUserColumns } from "./Helpers";
import { normalizeJSON } from "./JSON";
import { hydrateMessagesForResponse } from "./reactions";

export const loadTargetUser = async (
  place: CommandPlace,
  targetId = "",
): Promise<APIUser> => {
  const user = (await isInPlace(place, targetId))
    ? await getUser(targetId)
    : null;
  if (!user)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      place.spaceId === null
        ? "Use this command on someone in this DM"
        : "Use this command on a member of this space",
    );

  return user;
};

export const loadTargetMessage = async (
  { channelId }: CommandPlace,
  botId: string,
  isUserApp: boolean,
  targetId?: string,
): Promise<APIMessage> => {
  const message = targetId
    ? await db.query.messagesTable.findFirst({
        with: { author: { columns: publicUserColumns }, repliedTo: true },
        where: and(
          eq(messagesTable.id, BigInt(targetId)),
          eq(messagesTable.channelId, BigInt(channelId)),
          inArray(messagesTable.type, [MessageType.Default, MessageType.Reply]),
        ),
      })
    : undefined;
  if (!message)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Use this command on a message in this channel",
    );

  const [target] = await hydrateMessagesForResponse(
    [normalizeJSON(message) as unknown as APIMessage],
    botId,
  );
  return isUserApp ? { ...target, repliedTo: undefined } : target;
};
