import { BitField, userFlags } from "@mutualzz/bitfield";
import {
  createWidgetToken,
  verifyWidgetToken,
} from "@mutualzz/rest/util/WidgetToken";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { getAuthToken, getUser } from "@mutualzz/util";
import { ackMessages } from "@mutualzz/util/messages/ackMessages";
import { getUpNext } from "@mutualzz/util/upNext";
import { getWidgetChats } from "@mutualzz/util/widgetChats";
import { getWidgetInbox } from "@mutualzz/util/widgetInbox";
import {
  watchMessageWidgets,
  watchSpaceWidget,
} from "@mutualzz/util/widgetRefresh";
import { getWidgetSpace } from "@mutualzz/util/widgetSpace";
import {
  validateMessageAckParams,
  validateSpaceGetOneParams,
} from "@mutualzz/validators";
import type { NextFunction, Request, Response } from "express";

const unauthorized = () =>
  new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

const requireWidgetUser = async (req: Request) => {
  const widgetToken = req.get("x-widget-token");
  const userId = widgetToken ? await verifyWidgetToken(widgetToken) : null;
  const user = userId ? await getUser(userId, true) : null;
  if (!userId || !user) throw unauthorized();

  const flags = BitField.fromString(userFlags, user.flags.toString());
  if (flags.has("Deleted") || flags.has("Disabled")) throw unauthorized();
  return userId;
};

const validateChannelId = (id: string) =>
  validateMessageAckParams.shape.channelId.parse(id);

export default class WidgetsController {
  static async createToken(req: Request, res: Response, next: NextFunction) {
    try {
      const sessionToken = getAuthToken(req.headers.authorization ?? "");
      if (!req.user || !sessionToken) throw unauthorized();

      res.json({
        token: await createWidgetToken(req.user.id.toString(), sessionToken),
      });
    } catch (error) {
      next(error);
    }
  }

  static async upNext(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = await requireWidgetUser(req);

      res.set("Cache-Control", "no-store");
      res.json({ items: await getUpNext(userId) });
    } catch (error) {
      next(error);
    }
  }

  static async inbox(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = await requireWidgetUser(req);

      res.set("Cache-Control", "no-store");
      const inbox = await getWidgetInbox(userId);
      await watchMessageWidgets(userId);
      res.json(inbox);
    } catch (error) {
      next(error);
    }
  }

  static async chats(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = await requireWidgetUser(req);
      const channelIds = String(req.query.ids ?? "")
        .split(",")
        .filter(Boolean)
        .map((id) => validateChannelId(id));

      res.set("Cache-Control", "no-store");
      const items = await getWidgetChats(userId, channelIds);
      await watchMessageWidgets(userId);
      res.json({ items });
    } catch (error) {
      next(error);
    }
  }

  static async space(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = await requireWidgetUser(req);
      const { spaceId } = validateSpaceGetOneParams.parse(req.params);

      res.set("Cache-Control", "no-store");
      const space = await getWidgetSpace(userId, spaceId);
      await watchSpaceWidget(userId, spaceId);
      res.json(space);
    } catch (error) {
      next(error);
    }
  }

  static async ack(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = await requireWidgetUser(req);
      const { channelId, messageId } = validateMessageAckParams.parse(req.body);

      await ackMessages(userId, channelId, messageId);
      res.sendStatus(HttpStatusCode.NoContent);
    } catch (error) {
      next(error);
    }
  }
}
