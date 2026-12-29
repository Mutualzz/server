import { applicationBotsTable, db } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { getUser } from "@mutualzz/util";
import { validateApplicationParams } from "@mutualzz/validators";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const actAsBotMiddleware = async (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  try {
    const { applicationId } = validateApplicationParams.parse(req.params);

    const bot = await db.query.applicationBotsTable.findFirst({
      columns: { applicationId: true },
      where: eq(applicationBotsTable.applicationId, BigInt(applicationId)),
      with: { application: { columns: { ownerId: true } } },
    });

    if (!bot || bot.application.ownerId !== BigInt(req.user.id))
      throw new HttpException(HttpStatusCode.NotFound, "Bot not found");

    const botUser = await getUser(applicationId, true);
    if (!botUser)
      throw new HttpException(HttpStatusCode.NotFound, "Bot not found");

    req.botOwner = req.user;
    req.user = botUser;

    next();
  } catch (error) {
    next(error);
  }
};

export default actAsBotMiddleware;
