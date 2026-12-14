import {
  HttpException,
  HttpStatusCode,
  type APISpaceLink,
  type APISpaceTrait,
} from "@mutualzz/types";
import { resolveEmojiSlot, type TypingEmojiInput } from "./typingEmojis";
import { fileHostDomainFor } from "./fileHostDomains";
import { isLinkShortener } from "./linkShorteners";
import { loadGameCatalog } from "./GameCatalog";

interface SpaceTraitInput {
  text: string;
  emoji: TypingEmojiInput | null;
}

export const assertAllowedSpaceLinks = (links: APISpaceLink[]) => {
  for (const link of links) {
    const { hostname } = new URL(link.url);

    if (fileHostDomainFor(hostname))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "File-sharing links can't be added to a space profile",
      );

    if (isLinkShortener(hostname))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "Short links hide where they lead. Use the full link instead",
      );
  }
};

export const assertKnownGames = async (gameIds: string[]) => {
  const catalog = await loadGameCatalog();
  const knownGameIds = new Set(catalog.games.map((game) => game.id));

  if (gameIds.some((gameId) => !knownGameIds.has(gameId)))
    throw new HttpException(HttpStatusCode.BadRequest, "Unknown game");
};

export const resolveSpaceTraits = (
  userId: string,
  spaceId: string,
  traits: SpaceTraitInput[],
): Promise<APISpaceTrait[]> =>
  Promise.all(
    traits.map(async (trait) => ({
      text: trait.text,
      emoji: trait.emoji
        ? await resolveEmojiSlot(userId, trait.emoji, spaceId)
        : null,
    })),
  );
