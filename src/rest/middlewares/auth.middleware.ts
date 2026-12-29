import { verifySessionToken } from "@mutualzz/rest/util";
import { BitField, userFlags } from "@mutualzz/bitfield";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { getAuthToken, getUser } from "@mutualzz/util";
import type { NextFunction, Request, Response } from "express";
import { getBotToken, getBotLogin } from "../util/botAuth";

const { JWT_SECRET } = process.env;
if (!JWT_SECRET) throw new Error("JWT_SECRET is not defined");

const authMiddleware = async (
  req: Request,
  _: Response,
  next: NextFunction,
) => {
  try {
    if (!req.headers.authorization) return next();

    const token = getAuthToken(req.headers.authorization);
    if (!token)
      throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

    const botToken = getBotToken(req.headers.authorization);
    const botLogin = botToken ? await getBotLogin(botToken) : null;

    const userId = botToken
      ? botLogin?.userId
      : (await verifySessionToken(token))?.userId;

    if (!userId)
      throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

    const user = await getUser(userId, true);

    if (!user)
      throw new HttpException(HttpStatusCode.Unauthorized, "Unauthorized");

    const flags = BitField.fromString(userFlags, user.flags.toString());

    if (flags.has("Deleted"))
      throw new HttpException(
        HttpStatusCode.Unauthorized,
        "This account has been deleted",
      );

    if (flags.has("Disabled"))
      throw new HttpException(
        HttpStatusCode.Unauthorized,
        "This account has been disabled",
      );

    req.user = user;
    if (botLogin) {
      req.botOwner = botLogin.owner;
      req.botFlags = botLogin.flags;
    }
    next();
  } catch (err) {
    next(err);
  }
};

export default authMiddleware;
