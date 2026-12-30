import { BitField, userFlags } from "@mutualzz/bitfield";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";

const BOT_ROUTES = [
  "GET /@me",
  "PATCH /@me",
  "GET /@me/profile",
  "PUT /@me/profile",
  "POST /@me/profile/assets",

  "GET /applications/:id/commands",
  "PUT /applications/:id/commands",
  "GET /applications/:id/spaces/:id/commands",
  "PUT /applications/:id/spaces/:id/commands",

  "GET /spaces",
  "GET /spaces/:id",
  "GET /spaces/:id/roles",
  "GET /spaces/:id/roles/:id",
  "GET /spaces/:id/members",
  "GET /spaces/:id/members/:id",
  "DELETE /spaces/:id/members/@me",

  "POST /spaces/:id/members/:id/kick",
  "PATCH /spaces/:id/members/:id/timeout",
  "PUT /spaces/:id/members/:id/ban",
  "DELETE /spaces/:id/members/:id/unban",
  "GET /spaces/:id/bans",
  "GET /spaces/:id/bans/:id",
  "PUT /spaces/:id/members/:id/roles/:id",
  "DELETE /spaces/:id/members/:id/roles/:id",

  "GET /channels/:id",
  "POST /channels/:id/typing",

  "GET /channels/:id/messages",
  "POST /channels/:id/messages",
  "PATCH /channels/:id/messages/:id",
  "DELETE /channels/:id/messages/:id",
  "GET /channels/:id/messages/pins",
  "PUT /channels/:id/messages/:id/pin",
  "DELETE /channels/:id/messages/:id/pin",

  "GET /channels/:id/messages/:id/reactions",
  "PUT /channels/:id/messages/:id/reactions/@me",
  "DELETE /channels/:id/messages/:id/reactions/@me",
  "DELETE /channels/:id/messages/:id/reactions/:id",
  "DELETE /channels/:id/messages/:id/reactions/emoji",
  "DELETE /channels/:id/messages/:id/reactions",

  "GET /channels/:id/threads",
  "POST /channels/:id/threads",
  "PATCH /channels/:id/thread",
  "GET /channels/:id/thread-members",
  "PUT /channels/:id/thread-members/:id",
  "DELETE /channels/:id/thread-members/:id",
  "GET /channels/:id/forum",
  "POST /channels/:id/forum-posts",

  "POST /interactions/:token/replies",
  "PATCH /interactions/:token/replies/:id",
  "DELETE /interactions/:token/replies/:id",
  "PATCH /interactions/:token/message",
  "POST /interactions/:token/modal",
  "POST /interactions/:token/choices",
].map((route) => {
  const [method, path] = route.split(" ");
  return {
    method,
    pattern: new RegExp(
      `^${path.replaceAll(":id", "\\d+").replace(":token", "[\\w-]+")}$`,
      "i",
    ),
  };
});

const botAccessMiddleware = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  if (!req.user) return next();

  const flags = BitField.fromString(userFlags, req.user.flags.toString());

  if (!flags.has("Bot")) return next();

  const path = req.path.replace(/\/+$/, "");
  const method = req.method === "HEAD" ? "GET" : req.method;

  const isAllowed = BOT_ROUTES.some(
    (route) => route.method === method && route.pattern.test(path),
  );

  if (isAllowed) return next();

  next(
    new HttpException(HttpStatusCode.Forbidden, "Bots can't use this endpoint"),
  );
};

export default botAccessMiddleware;
