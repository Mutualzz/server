import { deleteCache, setCache } from "@mutualzz/cache";
import { db, userSettingsTable, usersTable } from "@mutualzz/database";
import {
  emitEvent,
  execNormalized,
  fireAndForget,
  fireAndForgetAll,
} from "@mutualzz/util";
import { ageVerificationProvider } from "@mutualzz/util/ageVerification";
import type { APIUserSettings } from "@mutualzz/types";
import {
  HttpException,
  HttpStatusCode,
  normalizeUserSettings,
} from "@mutualzz/types";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";

const isUnder18 = (dateOfBirth: string) => {
  const [year, month, day] = dateOfBirth.split("-").map(Number);
  const eighteenthBirthday = Date.UTC(year + 18, month - 1, day);
  return eighteenthBirthday > Date.now();
};

const findVerificationState = (userId: string) =>
  db.query.usersTable.findFirst({
    columns: {
      ageVerifiedAt: true,
      ageVerificationRef: true,
      dateOfBirth: true,
    },
    where: eq(usersTable.id, BigInt(userId)),
  });

const deleteProviderSession = (ref: string, userId: string) =>
  fireAndForget(() => ageVerificationProvider.deleteSession(ref), {
    label: "ageVerification:deleteSession",
    meta: { userId },
  });

const enableNsfw = async (userId: string) => {
  await db
    .insert(userSettingsTable)
    .values({ userId: BigInt(userId) })
    .onConflictDoNothing();

  const result = await execNormalized<APIUserSettings | null>(
    db
      .update(userSettingsTable)
      .set({ nsfwEnabled: true })
      .where(eq(userSettingsTable.userId, BigInt(userId)))
      .returning()
      .then((rows) => (rows.length ? rows[0] : null)),
  );
  if (!result) return;

  const normalized = normalizeUserSettings(result);

  fireAndForgetAll([
    {
      label: "event:UserSettingsUpdate",
      run: () =>
        emitEvent({
          event: "UserSettingsUpdate",
          user_id: userId,
          data: normalized,
        }),
      meta: { userId },
    },
    {
      label: "cache:set:userSettings",
      run: () => setCache("userSettings", userId, normalized),
      meta: { userId },
    },
  ]);
};

export default class AgeVerificationController {
  static async start(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const state = await findVerificationState(user.id);
      if (!state)
        throw new HttpException(HttpStatusCode.NotFound, "User not found");

      if (state.ageVerifiedAt) {
        res.status(HttpStatusCode.Success).json({ status: "verified" });
        return;
      }

      if (isUnder18(state.dateOfBirth))
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "You must be 18 or older to enable NSFW content",
        );

      const session = await ageVerificationProvider.createSession(user.id);

      await db
        .update(usersTable)
        .set({
          ageVerificationProvider: ageVerificationProvider.name,
          ageVerificationRef: session.ref,
        })
        .where(eq(usersTable.id, BigInt(user.id)));

      if (state.ageVerificationRef && state.ageVerificationRef !== session.ref)
        deleteProviderSession(state.ageVerificationRef, user.id);

      res
        .status(HttpStatusCode.Success)
        .json({ status: "pending", url: session.url });
    } catch (error) {
      next(error);
    }
  }

  static async check(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;

      const state = await findVerificationState(user.id);
      if (!state)
        throw new HttpException(HttpStatusCode.NotFound, "User not found");

      if (state.ageVerifiedAt) {
        res.status(HttpStatusCode.Success).json({ status: "verified" });
        return;
      }

      if (!state.ageVerificationRef) {
        res.status(HttpStatusCode.Success).json({ status: "none" });
        return;
      }

      const ref = state.ageVerificationRef;
      const result = await ageVerificationProvider.getSessionResult(ref);

      if (result.status === "pending") {
        res.status(HttpStatusCode.Success).json({ status: "pending" });
        return;
      }

      if (result.status === "verified" && result.userId === user.id) {
        await db
          .update(usersTable)
          .set({ ageVerifiedAt: new Date() })
          .where(eq(usersTable.id, BigInt(user.id)));
        await deleteCache("authUser", user.id);

        await enableNsfw(user.id);
        deleteProviderSession(ref, user.id);

        res.status(HttpStatusCode.Success).json({ status: "verified" });
        return;
      }

      await db
        .update(usersTable)
        .set({ ageVerificationRef: null })
        .where(eq(usersTable.id, BigInt(user.id)));
      deleteProviderSession(ref, user.id);

      res.status(HttpStatusCode.Success).json({ status: "failed" });
    } catch (error) {
      next(error);
    }
  }
}
