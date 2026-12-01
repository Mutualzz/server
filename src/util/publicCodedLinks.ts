import { toPublicUser } from "@mutualzz/database";
import type { APICodedLink, APIPrivateUser } from "@mutualzz/types";

const toPublicLinkUser = (user: APICodedLink["user"]) =>
  user ? toPublicUser({ ...user } as APIPrivateUser) : user;

export const toPublicCodedLinks = (links: APICodedLink[]): APICodedLink[] =>
  links.map((link) => ({
    ...link,
    ...(link.user && { user: toPublicLinkUser(link.user) }),
    ...(link.inviter && { inviter: toPublicLinkUser(link.inviter) }),
  }));
