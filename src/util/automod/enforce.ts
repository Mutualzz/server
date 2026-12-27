import { invalidateCache } from "@mutualzz/cache";
import { db, messagesTable } from "@mutualzz/database";
import {
  type APIAutoModAlert,
  type APIAutoModRule,
  type APIMessage,
  type APIUser,
  AUTOMOD_SPAM_THRESHOLDS,
  AutoModActionType,
  type AutoModContentSource,
  AutoModEventType,
  AutoModTriggerType,
  ChannelType,
  HttpException,
  HttpStatusCode,
  MessageType,
} from "@mutualzz/types";
import { messageFlags } from "@mutualzz/bitfield";
import { maskMarkdownEscapesAndCode } from "@mutualzz/validators";
import { createHash } from "node:crypto";
import { fireAndForgetAll } from "../fireAndForget.ts";
import {
  emitEvent,
  execNormalized,
  getChannel,
  getEveryoneRole,
  getMember,
  getMemberRoles,
  getSpace,
  hydrateMessagesForResponse,
  setChannelLastMessageId,
  Snowflake,
} from "@mutualzz/util";
import { applyMemberTimeout } from "../memberTimeout.ts";
import { resolveSpacePermissions } from "../permissions/space.ts";
import { redis } from "../Redis.ts";
import { recordSpaceAudit } from "../spaceAuditLog.ts";
import { createSystemMessage } from "../systemUser.ts";
import { countLinks, countUniqueMentions, spamFingerprint } from "./matcher.ts";
import { compiledRule, getCachedAutoModRules } from "./rules.ts";

const ALERT_CONTENT_MAX_LENGTH = 4000;
const DEFAULT_BLOCK_MESSAGE =
  "Your message was blocked by this space's AutoMod.";
const DEFAULT_BLOCK_CHANGE_MESSAGE =
  "This was blocked by this space's AutoMod.";

export interface AutoModSubject {
  spaceId: string;
  author: Pick<APIUser, "id">;
  source: AutoModContentSource;
  content: string | null | undefined;
  channelId?: string | null;
  parentChannelId?: string | null;
  notifyInChannel?: boolean;
}

interface Triggered {
  rule: APIAutoModRule;
  matchedKeyword: string | null;
}

const isProfileSource = (source: AutoModContentSource) =>
  source === "nickname" || source === "bio";

const isExempt = async (spaceId: string, userId: string) => {
  const space = await getSpace(spaceId);
  if (!space) return { exempt: true, roleIds: [] as string[] };
  if (String(space.ownerId) === userId)
    return { exempt: true, roleIds: [] as string[] };

  const everyoneRole = await getEveryoneRole(spaceId);
  const memberRoles = await getMemberRoles(spaceId, userId);
  const permissions = resolveSpacePermissions({
    spaceOwnerId: String(space.ownerId),
    userId,
    everyoneAllow: everyoneRole?.allow ?? 0n,
    everyoneDeny: everyoneRole?.deny ?? 0n,
    roleAllows: memberRoles.map((role) => role.allow),
    roleDenies: memberRoles.map((role) => role.deny ?? 0n),
  });

  return {
    exempt: permissions.has("Administrator") || permissions.has("ManageSpace"),
    roleIds: memberRoles.map((role) => String(role.id)),
  };
};

const appliesTo = (
  rule: APIAutoModRule,
  subject: AutoModSubject,
  roleIds: string[],
) => {
  if (!rule.enabled) return false;
  const wantedEvent = isProfileSource(subject.source)
    ? AutoModEventType.MemberUpdate
    : AutoModEventType.MessageSend;
  if (rule.eventType !== wantedEvent) return false;
  if (
    subject.source !== "message" &&
    (rule.triggerType === AutoModTriggerType.Spam ||
      rule.triggerType === AutoModTriggerType.MentionSpam)
  )
    return false;
  const channelIds = [subject.channelId, subject.parentChannelId].filter(
    (channelId): channelId is string => !!channelId,
  );
  if (channelIds.some((channelId) => rule.exemptChannelIds.includes(channelId)))
    return false;
  return !roleIds.some((roleId) => rule.exemptRoleIds.includes(roleId));
};

const bumpCounter = async (key: string, by: number, windowSeconds: number) => {
  const [[, total]] = (await redis
    .multi()
    .incrby(key, by)
    .expire(key, windowSeconds, "NX")
    .exec()) as [[Error | null, number]];
  return Number(total);
};

const spamMatch = async (rule: APIAutoModRule, subject: AutoModSubject) => {
  const checks = rule.triggerMetadata.spam;
  const content = subject.content ?? "";
  if (!checks) return null;
  const prefix = `automod:spam:${subject.spaceId}:${subject.author.id}`;
  const thresholds = AUTOMOD_SPAM_THRESHOLDS;

  if (checks.fastFlooding) {
    const total = await bumpCounter(
      `${prefix}:flood`,
      1,
      thresholds.fastFlooding.windowSeconds,
    );
    if (total > thresholds.fastFlooding.count) return "fastFlooding";
  }

  const fingerprint = spamFingerprint(content);
  if (checks.repeatedMessages && fingerprint) {
    const hash = createHash("sha1").update(fingerprint).digest("hex");
    const total = await bumpCounter(
      `${prefix}:repeat:${hash}`,
      1,
      thresholds.repeatedMessages.windowSeconds,
    );
    if (total >= thresholds.repeatedMessages.count) return "repeatedMessages";
  }

  const links = countLinks(content);
  if (checks.linkFloods && links > 0) {
    if (links >= thresholds.linkFloods.perMessage) return "linkFloods";
    const total = await bumpCounter(
      `${prefix}:links`,
      links,
      thresholds.linkFloods.windowSeconds,
    );
    if (total > thresholds.linkFloods.count) return "linkFloods";
  }

  const mentions = countUniqueMentions(maskMarkdownEscapesAndCode(content));
  if (checks.mentionRaids && mentions > 0) {
    const total = await bumpCounter(
      `${prefix}:mentions`,
      mentions,
      thresholds.mentionRaids.windowSeconds,
    );
    if (total > thresholds.mentionRaids.count) return "mentionRaids";
  }

  return null;
};

const ruleMatch = async (
  rule: APIAutoModRule,
  subject: AutoModSubject,
): Promise<Triggered | null> => {
  const content = subject.content ?? "";

  if (rule.triggerType === AutoModTriggerType.Spam) {
    const check = await spamMatch(rule, subject);
    return check ? { rule, matchedKeyword: check } : null;
  }

  if (!content.trim()) return null;

  if (rule.triggerType === AutoModTriggerType.MentionSpam) {
    const limit = rule.triggerMetadata.mentionTotalLimit ?? Infinity;
    const mentions = countUniqueMentions(maskMarkdownEscapesAndCode(content));
    return mentions > limit ? { rule, matchedKeyword: null } : null;
  }

  const matchedKeyword = compiledRule(rule).firstMatch(content);
  return matchedKeyword !== null ? { rule, matchedKeyword } : null;
};

const actionOf = (rule: APIAutoModRule, type: AutoModActionType) =>
  rule.actions.find((action) => action.type === type);

const alertFor = (
  triggered: Triggered,
  subject: AutoModSubject,
): APIAutoModAlert => {
  const timeout = actionOf(triggered.rule, AutoModActionType.Timeout);
  return {
    ruleId: triggered.rule.id,
    ruleName: triggered.rule.name,
    triggerType: triggered.rule.triggerType,
    source: subject.source,
    channelId: subject.channelId ?? null,
    matchedKeyword: triggered.matchedKeyword,
    blocked: !!actionOf(triggered.rule, AutoModActionType.BlockMessage),
    timeoutSeconds: timeout?.metadata?.durationSeconds ?? null,
  };
};

const postAlertMessage = async (
  alertChannelId: string,
  triggered: Triggered,
  subject: AutoModSubject,
) => {
  const channel = await getChannel(alertChannelId);
  if (
    !channel ||
    channel.type !== ChannelType.Text ||
    String(channel.spaceId) !== subject.spaceId
  )
    return;

  const inserted = await execNormalized<APIMessage>(
    db
      .insert(messagesTable)
      .values({
        id: BigInt(Snowflake.generate()),
        type: MessageType.AutoModAlert,
        authorId: BigInt(subject.author.id),
        channelId: BigInt(channel.id),
        spaceId: BigInt(subject.spaceId),
        content: (subject.content ?? "").slice(0, ALERT_CONTENT_MAX_LENGTH),
        embeds: [{ type: "automod", automod: alertFor(triggered, subject) }],
      })
      .returning()
      .then((rows) => rows[0]),
  );
  if (!inserted) return;

  const [hydrated] = await hydrateMessagesForResponse(
    [{ ...inserted, channel }],
    subject.author.id,
  );

  await emitEvent({
    event: "MessageCreate",
    channel_id: channel.id,
    data: hydrated,
  });
  await setChannelLastMessageId(channel.id, hydrated.id);
  await invalidateCache("messages", channel.id);
};

const timeoutMember = async (
  durationSeconds: number,
  triggered: Triggered,
  subject: AutoModSubject,
) => {
  const member = await getMember(subject.spaceId, subject.author.id);
  if (!member) return;
  await applyMemberTimeout({
    spaceId: subject.spaceId,
    userId: subject.author.id,
    previousTimeoutUntil: member.timeoutUntil,
    nextTimeout: new Date(Date.now() + durationSeconds * 1000),
    actorId: null,
    audit: {
      action: "automod.timeout",
      metadata: {
        ruleId: triggered.rule.id,
        name: triggered.rule.name,
      },
    },
  });
};

const runSideEffects = (triggered: Triggered[], subject: AutoModSubject) => {
  const tasks = triggered.flatMap((entry) => {
    const metadata = {
      ruleId: entry.rule.id,
      name: entry.rule.name,
      source: subject.source,
      channelId: subject.channelId ?? null,
      matchedKeyword: entry.matchedKeyword,
    };
    const alert = actionOf(entry.rule, AutoModActionType.SendAlertMessage);
    const timeout = actionOf(entry.rule, AutoModActionType.Timeout);
    const blocks = !!actionOf(entry.rule, AutoModActionType.BlockMessage);

    if (blocks)
      recordSpaceAudit({
        spaceId: subject.spaceId,
        actorId: null,
        action: "automod.block_message",
        targetId: subject.author.id,
        metadata,
      });
    if (alert)
      recordSpaceAudit({
        spaceId: subject.spaceId,
        actorId: null,
        action: "automod.alert",
        targetId: subject.author.id,
        metadata,
      });

    return [
      ...(alert?.metadata?.channelId
        ? [
            {
              label: `automod:alert:${entry.rule.id}`,
              run: () =>
                postAlertMessage(
                  alert.metadata?.channelId as string,
                  entry,
                  subject,
                ),
            },
          ]
        : []),
      ...(timeout?.metadata?.durationSeconds
        ? [
            {
              label: `automod:timeout:${entry.rule.id}`,
              run: () =>
                timeoutMember(
                  timeout.metadata?.durationSeconds as number,
                  entry,
                  subject,
                ),
            },
          ]
        : []),
    ];
  });
  fireAndForgetAll(tasks);
};

const sendBlockedNotice = async (
  triggered: Triggered,
  subject: AutoModSubject,
  text: string,
) => {
  if (!subject.channelId) return;
  const notice = await createSystemMessage(
    subject.channelId,
    text,
    messageFlags.Ephemeral,
  );
  await emitEvent({
    event: "MessageCreate",
    user_id: subject.author.id,
    data: {
      ...notice,
      spaceId: subject.spaceId,
      embeds: [{ type: "automod", automod: alertFor(triggered, subject) }],
    },
  });
};

export async function enforceAutoMod(subject: AutoModSubject) {
  const rules = await getCachedAutoModRules(subject.spaceId);
  if (!rules.some((rule) => rule.enabled)) return;

  const { exempt, roleIds } = await isExempt(
    subject.spaceId,
    subject.author.id,
  );
  if (exempt) return;

  const applicable = rules.filter((rule) => appliesTo(rule, subject, roleIds));
  if (applicable.length === 0) return;

  const triggered = (
    await Promise.all(applicable.map((rule) => ruleMatch(rule, subject)))
  ).filter((entry): entry is Triggered => entry !== null);
  if (triggered.length === 0) return;

  runSideEffects(triggered, subject);

  const blocking = triggered.find(
    (entry) => !!actionOf(entry.rule, AutoModActionType.BlockMessage),
  );
  if (!blocking) return;

  const customMessage = actionOf(blocking.rule, AutoModActionType.BlockMessage)
    ?.metadata?.customMessage;
  const isMessage = subject.source === "message";
  const text =
    customMessage ||
    (isMessage ? DEFAULT_BLOCK_MESSAGE : DEFAULT_BLOCK_CHANGE_MESSAGE);

  if (isMessage && subject.notifyInChannel)
    await sendBlockedNotice(blocking, subject, text).catch(() => undefined);

  throw new HttpException(HttpStatusCode.BadRequest, text, [
    { path: "automod", message: blocking.rule.id },
  ]);
}
