import { canSpaceUseVanity } from "@mutualzz/bitfield";
import { db, spaceMembersTable, spacesTable } from "@mutualzz/database";
import type { APIInvite, APISpace } from "@mutualzz/types";
import { ChannelType, InviteType } from "@mutualzz/types";
import {
  execNormalized,
  filterVisibleChannelsForUser,
  getSpaceHydrated,
} from "@mutualzz/util";
import { eq } from "drizzle-orm";

export type VanityInvite = Pick<
  APIInvite,
  | "type"
  | "code"
  | "spaceId"
  | "space"
  | "channelId"
  | "channel"
  | "maxUses"
  | "uses"
  | "expiresAt"
>;

export const inviteSpaceColumns = {
  id: true,
  name: true,
  icon: true,
  description: true,
  flags: true,
  nsfw: true,
  vanityCode: true,
  banner: true,
  bannerColor: true,
  inviteBackground: true,
  traits: true,
  gameIds: true,
  links: true,
  showLinks: true,
} as const;

export function isSpaceVanityCode(
  space: Pick<APISpace, "flags" | "vanityCode">,
  code: string,
) {
  return (
    !!space.vanityCode &&
    space.vanityCode === code.toLowerCase() &&
    canSpaceUseVanity(space.flags)
  );
}

async function getLandingChannel(spaceId: string) {
  const space = await getSpaceHydrated(spaceId);
  if (!space) return null;

  const visibleChannels = filterVisibleChannelsForUser(space, 0n, []);
  return (
    visibleChannels.find(
      (channel) =>
        channel.type === ChannelType.Text &&
        channel.id === space.vanityChannelId,
    ) ??
    visibleChannels.find((channel) => channel.type === ChannelType.Text) ??
    visibleChannels.find((channel) => channel.type !== ChannelType.Category) ??
    null
  );
}

export async function findVanityInvite(
  code: string,
  viewerId?: string,
): Promise<VanityInvite | null> {
  const space = await execNormalized<APISpace>(
    db.query.spacesTable.findFirst({
      columns: inviteSpaceColumns,
      where: eq(spacesTable.vanityCode, code.toLowerCase()),
      with: viewerId
        ? {
            members: {
              where: eq(spaceMembersTable.userId, BigInt(viewerId)),
            },
          }
        : undefined,
    }),
  );

  if (!space?.vanityCode || !isSpaceVanityCode(space, code)) return null;

  const channel = await getLandingChannel(space.id);

  return {
    type: InviteType.Space,
    code: space.vanityCode,
    spaceId: space.id,
    space,
    channelId: channel?.id ?? null,
    channel: channel
      ? ({
          id: channel.id,
          name: channel.name,
          type: channel.type,
        } as APIInvite["channel"])
      : null,
    maxUses: 0,
    uses: 0,
    expiresAt: null,
  };
}
