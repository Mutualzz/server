import {
  ExpressionType,
  HttpException,
  HttpStatusCode,
  type APITypingEmoji,
  type APITypingEmojis,
} from "@mutualzz/types";
import { getExpression, getMember } from "./Helpers";
import { requireSpacePermissions } from "./permissions/space";

export type TypingEmojiInput =
  | { type: "unicode"; value: string }
  | { type: "expression"; id: string };

const rejectEmoji = () =>
  new HttpException(
    HttpStatusCode.BadRequest,
    "You can't use that emoji as a typing indicator",
  );

const canUseExternalEmojis = async (spaceId: string, userId: string) => {
  try {
    await requireSpacePermissions({
      spaceId,
      userId,
      needed: ["UseExternalEmojis"],
    });
    return true;
  } catch {
    return false;
  }
};

async function resolveSlot(
  userId: string,
  slot: TypingEmojiInput,
  contextSpaceId: string | null,
): Promise<APITypingEmoji> {
  if (slot.type === "unicode") return { type: "unicode", value: slot.value };

  const expression = await getExpression(slot.id);
  if (!expression || expression.type !== ExpressionType.Emoji)
    throw rejectEmoji();

  const expressionSpaceId = expression.spaceId
    ? String(expression.spaceId)
    : null;

  if (!expressionSpaceId) {
    if (String(expression.authorId) !== userId) throw rejectEmoji();
  } else if (expressionSpaceId !== contextSpaceId) {
    if (!(await getMember(expressionSpaceId, userId, true)))
      throw rejectEmoji();
    if (contextSpaceId && !(await canUseExternalEmojis(contextSpaceId, userId)))
      throw rejectEmoji();
  }

  return {
    type: "expression",
    id: String(expression.id),
    name: expression.name,
    animated: !!expression.animated,
    assetHash: expression.assetHash,
    spaceId: expressionSpaceId,
  };
}

export async function resolveTypingEmojis(
  userId: string,
  input: TypingEmojiInput[] | null,
  contextSpaceId: string | null,
): Promise<APITypingEmojis | null> {
  if (!input) return null;
  if (input.length !== 3) throw rejectEmoji();

  const [first, second, third] = await Promise.all(
    input.map((slot) => resolveSlot(userId, slot, contextSpaceId)),
  );
  return [first, second, third];
}
