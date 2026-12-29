interface MessageShape {
  authorId: unknown;
  channelId: unknown;
  content: unknown;
  mentions?: { type: string; id: unknown }[];
}

type PlainObject = Record<string, unknown>;

const isPlainObject = (value: unknown): value is PlainObject => {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const isMessage = (value: object): value is MessageShape =>
  "authorId" in value && "channelId" in value && "content" in value;

const canReadMessage = (message: MessageShape, botId: string) =>
  String(message.authorId) === botId ||
  (typeof message.content === "string" &&
    message.content.includes(`<@${botId}>`)) ||
  (message.mentions ?? []).some(
    (mention) => mention.type === "user" && String(mention.id) === botId,
  );

const hideInside = (value: PlainObject, botId: string): PlainObject =>
  Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "targetMessage" && isPlainObject(entry)
        ? hideInside(entry, botId)
        : hideMessageContent(entry, botId),
    ]),
  );

export const hideMessageContent = (value: unknown, botId: string): unknown => {
  if (Array.isArray(value))
    return value.map((entry) => hideMessageContent(entry, botId));
  if (!isPlainObject(value)) return value;

  const copy = hideInside(value, botId);
  if (!isMessage(copy) || canReadMessage(copy, botId)) return copy;

  return {
    ...copy,
    content: "",
    embeds: [],
    codedLinks: [],
    attachments: [],
    expressionIds: [],
    expressions: [],
    components: [],
  };
};
