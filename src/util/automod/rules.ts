import { db, spaceAutoModRulesTable } from "@mutualzz/database";
import type {
  APIAutoModRule,
  AutoModEventType,
  AutoModTriggerType,
} from "@mutualzz/types";
import { eq } from "drizzle-orm";
import { redis } from "../Redis.ts";
import { type CompiledRule, compileTriggerMatcher } from "./matcher.ts";

export type AutoModRuleRow = typeof spaceAutoModRulesTable.$inferSelect;

const RULES_CACHE_SECONDS = 3600;
const COMPILED_CACHE_LIMIT = 2000;

const rulesKey = (spaceId: string) => `automod:rules:${spaceId}`;

export const serializeAutoModRule = (row: AutoModRuleRow): APIAutoModRule => ({
  id: row.id.toString(),
  spaceId: row.spaceId.toString(),
  creatorId: row.creatorId?.toString() ?? null,
  name: row.name,
  eventType: row.eventType as AutoModEventType,
  triggerType: row.triggerType as AutoModTriggerType,
  triggerMetadata: row.triggerMetadata,
  actions: row.actions,
  enabled: row.enabled,
  exemptRoleIds: row.exemptRoleIds,
  exemptChannelIds: row.exemptChannelIds,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export const listAutoModRuleRows = (spaceId: string) =>
  db
    .select()
    .from(spaceAutoModRulesTable)
    .where(eq(spaceAutoModRulesTable.spaceId, BigInt(spaceId)))
    .orderBy(spaceAutoModRulesTable.id);

export const getCachedAutoModRules = async (
  spaceId: string,
): Promise<APIAutoModRule[]> => {
  const cached = await redis.get(rulesKey(spaceId));
  if (cached) return JSON.parse(cached) as APIAutoModRule[];

  const rules = (await listAutoModRuleRows(spaceId)).map(serializeAutoModRule);
  await redis.set(
    rulesKey(spaceId),
    JSON.stringify(rules),
    "EX",
    RULES_CACHE_SECONDS,
  );
  return rules;
};

export const invalidateAutoModRules = (spaceId: string) =>
  redis.del(rulesKey(spaceId));

const compiledRules = new Map<string, CompiledRule>();

export const compiledRule = (rule: APIAutoModRule) => {
  const key = `${rule.id}:${new Date(rule.updatedAt).getTime()}`;
  const cached = compiledRules.get(key);
  if (cached) return cached;

  if (compiledRules.size >= COMPILED_CACHE_LIMIT) compiledRules.clear();
  const compiled = compileTriggerMatcher(
    rule.triggerType,
    rule.triggerMetadata,
  );
  compiledRules.set(key, compiled);
  return compiled;
};
