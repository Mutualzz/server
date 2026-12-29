import { applicationBotFlags, BitField } from "@mutualzz/bitfield";
import { hideMessageContent } from "@mutualzz/util/messageContent";
import type { NextFunction, Request, Response } from "express";

const messageContentMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (req.botFlags === undefined) return next();

  const flags = BitField.fromBits(applicationBotFlags, req.botFlags);
  if (flags.has("MessageContent")) return next();

  const botId = String(req.user.id);
  const sendJson = res.json.bind(res);
  res.json = (body) => sendJson(hideMessageContent(body, botId));

  next();
};

export default messageContentMiddleware;
