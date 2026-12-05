import type { fontsTable } from "@mutualzz/database";
import type { APIFont } from "@mutualzz/types";
import { normalizeJSON } from "./JSON";

export const toAPIFont = ({
  storageKey,
  ...font
}: typeof fontsTable.$inferSelect): APIFont =>
  normalizeJSON(font) as unknown as APIFont;
