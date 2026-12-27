import { HttpException, HttpStatusCode } from "@mutualzz/types";
import type { NextFunction, Request, Response } from "express";

const PUBLIC_ROUTES: { methods: string[]; pattern: RegExp }[] = [
  { methods: ["GET", "POST"], pattern: /^\/auth(\/[^/]+){1,2}$/i },
  { methods: ["POST"], pattern: /^\/oauth\/connections\/complete$/i },
  { methods: ["POST"], pattern: /^\/appeals$/i },
  { methods: ["GET"], pattern: /^\/health(\/(live|ready|processes))?$/i },
  { methods: ["GET"], pattern: /^\/client-versions$/i },
  { methods: ["GET"], pattern: /^\/index\/ack$/i },
  { methods: ["GET"], pattern: /^\/widgets\/(up-next|inbox|chats|spaces\/\d+)$/i },
  { methods: ["POST"], pattern: /^\/widgets\/ack$/i },
  { methods: ["GET"], pattern: /^\/invites\/[^/]+$/i },
  { methods: ["GET"], pattern: /^\/games\/(catalog|icon)$/i },
  { methods: ["GET"], pattern: /^\/expressions\/[^/]+$/i },
  { methods: ["GET"], pattern: /^\/applications\/\d+$/i },
  {
    methods: ["GET"],
    pattern: /^\/users\/[^/]+(\/(profile|recent-activities|connections))?$/i,
  },
];

const requireAuthMiddleware = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  if (req.user) return next();

  const path = req.path.replace(/\/+$/, "");
  const method = req.method === "HEAD" ? "GET" : req.method;

  const isPublic = PUBLIC_ROUTES.some(
    (route) => route.methods.includes(method) && route.pattern.test(path),
  );
  if (isPublic) return next();

  next(new HttpException(HttpStatusCode.Unauthorized, "Unauthorized"));
};

export default requireAuthMiddleware;
