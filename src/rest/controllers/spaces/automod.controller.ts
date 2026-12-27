import { db, spaceAutoModRulesTable } from "@mutualzz/database";
import {
  type APIAutoModAction,
  type APIAutoModTriggerMetadata,
  AUTOMOD_RULE_LIMITS,
  AutoModActionType,
  type AutoModTriggerType,
  automodEventTypeFor,
  ChannelType,
  HttpException,
  HttpStatusCode,
} from "@mutualzz/types";
import { getSpaceHydrated, Snowflake } from "@mutualzz/util";
import { isValidRegexPattern } from "@mutualzz/util/automod/matcher.ts";
import {
  type AutoModRuleRow,
  invalidateAutoModRules,
  listAutoModRuleRows,
  serializeAutoModRule,
} from "@mutualzz/util/automod/rules.ts";
import { requireSpacePermissions } from "@mutualzz/util/permissions/space";
import {
  auditReason,
  createdAuditChanges,
  deletedAuditChanges,
  diffAuditChanges,
  recordSpaceAudit,
} from "@mutualzz/util/spaceAuditLog.ts";
import {
  automodRuleIssues,
  createAutoModRuleSchema,
  normalizeAutoModMetadata,
  patchAutoModRuleSchema,
} from "@mutualzz/validators";
import { and, eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";

const validateSpaceParams = z.object({ spaceId: z.string().regex(/^\d+$/) });
const validateRuleParams = z.object({
  spaceId: z.string().regex(/^\d+$/),
  ruleId: z.string().regex(/^\d+$/),
});

const AUDIT_KEYS = [
  "name",
  "enabled",
  "triggerMetadata",
  "actions",
  "exemptRoleIds",
  "exemptChannelIds",
] as const;

const auditSnapshot = (row: AutoModRuleRow) => ({
  name: row.name,
  enabled: row.enabled,
  triggerMetadata: JSON.stringify(row.triggerMetadata),
  actions: JSON.stringify(row.actions),
  exemptRoleIds: row.exemptRoleIds.join(","),
  exemptChannelIds: row.exemptChannelIds.join(","),
});

const requireManager = async (
  spaceId: string,
  userId: string,
  actions: APIAutoModAction[] | null,
) => {
  const { permissions } = await requireSpacePermissions({
    spaceId,
    userId,
    needed: ["ManageSpace"],
  });
  if (
    actions?.some((action) => action.type === AutoModActionType.Timeout) &&
    !permissions.has("Administrator") &&
    !permissions.has("ModerateMembers")
  )
    throw new HttpException(
      HttpStatusCode.Forbidden,
      "You need Moderate Members to use the timeout action",
    );
};

const findRule = async (spaceId: string, ruleId: string) => {
  const [row] = await db
    .select()
    .from(spaceAutoModRulesTable)
    .where(
      and(
        eq(spaceAutoModRulesTable.id, BigInt(ruleId)),
        eq(spaceAutoModRulesTable.spaceId, BigInt(spaceId)),
      ),
    );
  if (!row) throw new HttpException(HttpStatusCode.NotFound, "Rule not found");
  return row;
};

const assertRuleShape = async (
  spaceId: string,
  triggerType: AutoModTriggerType,
  metadata: APIAutoModTriggerMetadata,
  actions: APIAutoModAction[],
  exemptRoleIds: string[],
  exemptChannelIds: string[],
) => {
  const issues = automodRuleIssues(triggerType, metadata, actions);

  (metadata.regexPatterns ?? []).forEach((pattern, index) => {
    if (!isValidRegexPattern(pattern))
      issues.push({
        path: `triggerMetadata.regexPatterns.${index}`,
        message: "This pattern isn't a valid regular expression",
      });
  });

  const space = await getSpaceHydrated(spaceId);
  if (!space)
    throw new HttpException(HttpStatusCode.NotFound, "Space not found");
  const channels = new Map(
    (space.channels ?? []).map((channel) => [String(channel.id), channel]),
  );
  const roleIds = new Set((space.roles ?? []).map((role) => String(role.id)));

  actions.forEach((action, index) => {
    const channelId = action.metadata?.channelId;
    if (action.type !== AutoModActionType.SendAlertMessage || !channelId)
      return;
    if (channels.get(channelId)?.type !== ChannelType.Text)
      issues.push({
        path: `actions.${index}`,
        message: "Alerts need a text channel in this space",
      });
  });
  if (exemptRoleIds.some((roleId) => !roleIds.has(roleId)))
    issues.push({ path: "exemptRoleIds", message: "Unknown role" });
  if (exemptChannelIds.some((channelId) => !channels.has(channelId)))
    issues.push({ path: "exemptChannelIds", message: "Unknown channel" });

  if (issues.length > 0)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      issues[0].message,
      issues,
    );
};

const cleanActions = (actions: APIAutoModAction[]): APIAutoModAction[] =>
  actions.map((action) => {
    if (action.type === AutoModActionType.BlockMessage)
      return {
        type: action.type,
        metadata: { customMessage: action.metadata?.customMessage || null },
      };
    if (action.type === AutoModActionType.SendAlertMessage)
      return {
        type: action.type,
        metadata: { channelId: action.metadata?.channelId },
      };
    return {
      type: action.type,
      metadata: { durationSeconds: action.metadata?.durationSeconds },
    };
  });

export default class SpaceAutoModController {
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      await requireManager(spaceId, user.id, null);

      const rows = await listAutoModRuleRows(spaceId);
      res.status(HttpStatusCode.Success).json(rows.map(serializeAutoModRule));
    } catch (err) {
      next(err);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceParams.parse(req.params);
      const body = createAutoModRuleSchema.parse(req.body);
      const metadata = normalizeAutoModMetadata(
        body.triggerType,
        body.triggerMetadata,
      );
      const actions = cleanActions(body.actions);

      await requireManager(spaceId, user.id, actions);
      await assertRuleShape(
        spaceId,
        body.triggerType,
        metadata,
        actions,
        body.exemptRoleIds,
        body.exemptChannelIds,
      );

      const existing = await listAutoModRuleRows(spaceId);
      const sameType = existing.filter(
        (row) => row.triggerType === body.triggerType,
      ).length;
      if (sameType >= AUTOMOD_RULE_LIMITS[body.triggerType])
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "This space already has the most rules of this type",
        );

      const [row] = await db
        .insert(spaceAutoModRulesTable)
        .values({
          id: BigInt(Snowflake.generate()),
          spaceId: BigInt(spaceId),
          creatorId: BigInt(user.id),
          name: body.name,
          eventType: automodEventTypeFor(body.triggerType),
          triggerType: body.triggerType,
          triggerMetadata: metadata,
          actions,
          enabled: body.enabled,
          exemptRoleIds: [...new Set(body.exemptRoleIds)],
          exemptChannelIds: [...new Set(body.exemptChannelIds)],
        })
        .returning();

      await invalidateAutoModRules(spaceId);

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "automod.rule_create",
        targetId: row.id,
        metadata: { name: row.name },
        changes: createdAuditChanges(auditSnapshot(row), AUDIT_KEYS),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.Created).json(serializeAutoModRule(row));
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, ruleId } = validateRuleParams.parse(req.params);
      const body = patchAutoModRuleSchema.parse(req.body);
      const row = await findRule(spaceId, ruleId);
      const triggerType = row.triggerType as AutoModTriggerType;

      const metadata = body.triggerMetadata
        ? normalizeAutoModMetadata(triggerType, body.triggerMetadata)
        : { ...row.triggerMetadata };
      const actions = body.actions ? cleanActions(body.actions) : row.actions;
      const exemptRoleIds = body.exemptRoleIds
        ? [...new Set(body.exemptRoleIds)]
        : row.exemptRoleIds;
      const exemptChannelIds = body.exemptChannelIds
        ? [...new Set(body.exemptChannelIds)]
        : row.exemptChannelIds;

      await requireManager(spaceId, user.id, body.actions ? actions : null);
      await assertRuleShape(
        spaceId,
        triggerType,
        metadata,
        actions,
        exemptRoleIds,
        exemptChannelIds,
      );

      const [updated] = await db
        .update(spaceAutoModRulesTable)
        .set({
          name: body.name ?? row.name,
          enabled: body.enabled ?? row.enabled,
          triggerMetadata: metadata,
          actions,
          exemptRoleIds,
          exemptChannelIds,
          updatedAt: new Date(),
        })
        .where(eq(spaceAutoModRulesTable.id, row.id))
        .returning();

      await invalidateAutoModRules(spaceId);

      const changes = diffAuditChanges(
        auditSnapshot(row),
        auditSnapshot(updated),
        AUDIT_KEYS,
      );
      if (changes.length > 0)
        recordSpaceAudit({
          spaceId,
          actorId: user.id,
          action: "automod.rule_update",
          targetId: updated.id,
          metadata: { name: updated.name },
          changes,
          reason: auditReason(req),
        });

      res.status(HttpStatusCode.Success).json(serializeAutoModRule(updated));
    } catch (err) {
      next(err);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId, ruleId } = validateRuleParams.parse(req.params);
      const row = await findRule(spaceId, ruleId);
      await requireManager(spaceId, user.id, null);

      await db
        .delete(spaceAutoModRulesTable)
        .where(eq(spaceAutoModRulesTable.id, row.id));
      await invalidateAutoModRules(spaceId);

      recordSpaceAudit({
        spaceId,
        actorId: user.id,
        action: "automod.rule_delete",
        targetId: row.id,
        metadata: { name: row.name },
        changes: deletedAuditChanges(auditSnapshot(row), AUDIT_KEYS),
        reason: auditReason(req),
      });

      res.status(HttpStatusCode.NoContent).end();
    } catch (err) {
      next(err);
    }
  }
}
