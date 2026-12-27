import type {
  APISpaceAuditLogChange,
  SpaceAuditLogValue,
} from "@mutualzz/types";

const IGNORED_CHANGE_KEYS = new Set(["updatedAt", "createdAt"]);

export const toAuditValue = (value: unknown): SpaceAuditLogValue => {
  if (value === undefined || value === null) return null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  if (Array.isArray(value)) return value.map(toAuditValue);
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, toAuditValue(entry)]),
    );
  return String(value);
};

export const toAuditMetadata = (metadata: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(metadata)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, toAuditValue(value)]),
  );

export const diffAuditChanges = (
  before: object | null | undefined,
  after: object | null | undefined,
  keys?: readonly string[],
): APISpaceAuditLogChange[] => {
  const beforeRecord = (before ?? {}) as Record<string, unknown>;
  const afterRecord = (after ?? {}) as Record<string, unknown>;
  const changeKeys = keys ?? [
    ...new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)]),
  ];

  const changes: APISpaceAuditLogChange[] = [];
  for (const key of changeKeys) {
    if (IGNORED_CHANGE_KEYS.has(key)) continue;
    const oldValue = toAuditValue(beforeRecord[key]);
    const newValue = toAuditValue(afterRecord[key]);
    if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
    changes.push({ key, old: oldValue, new: newValue });
  }
  return changes;
};

export const createdAuditChanges = (created: object, keys: readonly string[]) =>
  diffAuditChanges(null, created, keys);

export const deletedAuditChanges = (deleted: object, keys: readonly string[]) =>
  diffAuditChanges(deleted, null, keys);
