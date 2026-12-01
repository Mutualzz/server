import { JSONReplacer } from "./JSON";

const sharedJsonBodies = new WeakMap<object, string | null>();

export const markShared = (data: unknown) => {
  if (data !== null && typeof data === "object")
    sharedJsonBodies.set(data, null);
};

export const isShared = (data: unknown): data is object =>
  data !== null && typeof data === "object" && sharedJsonBodies.has(data);

export const jsonBody = (data: unknown): string => {
  if (!isShared(data)) return JSON.stringify(data, JSONReplacer) ?? "null";

  const cached = sharedJsonBodies.get(data);
  if (cached != null) return cached;

  const body = JSON.stringify(data, JSONReplacer);
  sharedJsonBodies.set(data, body);
  return body;
};
