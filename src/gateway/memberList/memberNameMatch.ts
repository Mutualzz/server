import { spaceMembersTable, usersTable } from "@mutualzz/database";
import { ilike, or } from "drizzle-orm";

export function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

export function nameMatches(query: string) {
  const pattern = `%${escapeLikePattern(query)}%`;
  return or(
    ilike(spaceMembersTable.nickname, pattern),
    ilike(usersTable.globalName, pattern),
    ilike(usersTable.username, pattern),
  );
}
