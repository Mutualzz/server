import { sql } from "drizzle-orm";

const MAX_POSTGRES_BIGINT = 2n ** 63n - 1n;

const isPostgresBigint = (id: string) =>
  /^\d{1,19}$/.test(id) && BigInt(id) <= MAX_POSTGRES_BIGINT;

export const bigintArray = (ids: string[]) =>
  sql.raw(
    `ARRAY[${ids
      .filter(isPostgresBigint)
      .map((id) => `'${BigInt(id)}'`)
      .join(",")}]::bigint[]`,
  );
