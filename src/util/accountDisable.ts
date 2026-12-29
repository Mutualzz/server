import { BitField, userFlags } from "@mutualzz/bitfield";
import { deleteCache } from "@mutualzz/cache";
import { db, staffActionsTable, usersTable } from "@mutualzz/database";
import { revokeAllSessions } from "@mutualzz/rest/util/Session";
import type { StaffActionType } from "@mutualzz/types";
import { eq } from "drizzle-orm";
import { buildAppealUrl, generateAppealToken } from "./Appeals";
import { closeOwnedBotSessions } from "./bots";
import { fireAndForget } from "./fireAndForget";
import { getUser } from "./Helpers";
import { postmark } from "./Postmark";
import { emitEvent } from "./RabbitMQ";
import { Snowflake } from "./Snowflake";
import { emitUserUpdate } from "./UserEvents";

interface SetUserDisabledOptions {
  target: {
    id: string;
    email: string;
    username: string;
    flags: string | bigint;
  };
  actorId: string;
  disabled: boolean;
  reason: string | null;
  notifyUser: boolean;
}

export const setUserDisabled = async ({
  target,
  actorId,
  disabled,
  reason,
  notifyUser,
}: SetUserDisabledOptions) => {
  const newFlags = BitField.fromString(userFlags, target.flags.toString())
    .set("Disabled", disabled)
    .toBigInt();

  await db
    .update(usersTable)
    .set({ flags: newFlags })
    .where(eq(usersTable.id, BigInt(target.id)))
    .execute();

  await db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: BigInt(target.id),
    action: (disabled
      ? "user.disable"
      : "user.enable") satisfies StaffActionType,
    reason,
  });

  await Promise.all([
    deleteCache("authUser", target.id),
    deleteCache("user", target.id),
  ]);

  if (disabled) {
    await revokeAllSessions(target.id);
    await closeOwnedBotSessions(target.id);

    fireAndForget(
      () =>
        emitEvent({
          event: "UserForceLogout",
          user_id: target.id,
          data: {},
        }),
      { label: "event:UserForceLogout (setUserDisabled)" },
    );

    if (notifyUser)
      fireAndForget(
        async () => {
          const appealToken = await generateAppealToken(target.id);

          const sentEmail = await postmark.sendEmailWithTemplate({
            From: "moderation@mutualzz.com",
            To: target.email,
            MessageStream: "account-moderation",
            TemplateAlias: "account-disabled",
            TemplateModel: {
              username: target.username,
              reason,
              appealUrl: buildAppealUrl(appealToken),
            },
          });

          if (sentEmail.ErrorCode !== 0)
            throw new Error(
              `Postmark ErrorCode ${sentEmail.ErrorCode}: ${sentEmail.Message}`,
            );
        },
        { label: "email:account-disabled" },
      );
  }

  const updated = await getUser(target.id, true);
  if (updated)
    fireAndForget(() => emitUserUpdate(updated), {
      label: "event:UserUpdate (setUserDisabled)",
    });

  return updated;
};
