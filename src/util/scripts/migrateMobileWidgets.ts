import "dotenv/config";

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  closeDatabase,
  db,
  spaceMemberProfileVersionsTable,
  startDatabase,
  userProfileVersionsTable,
} from "@mutualzz/database";
import type {
  APIMobileProfileBlock,
  APIProfileBlock,
  APIProfileMobileLayoutEntry,
} from "@mutualzz/types";
import { eq, sql } from "drizzle-orm";
import { mergeMobileWidgets } from "../mobileWidgetMerge.ts";
import { SERVER_ROOT } from "../serverRoot.ts";

const apply = process.argv.includes("--apply");

const stats = { snapshots: 0 };

const backup: Record<string, unknown>[] = [];
const pendingUpdates: (() => Promise<unknown>)[] = [];

interface LegacySnapshot {
  blocks?: APIProfileBlock[] | null;
  mobileBlocks?: APIMobileProfileBlock[] | null;
  mobileLayout?: APIProfileMobileLayoutEntry[] | null;
}

const convertSnapshot = <Snapshot extends LegacySnapshot>(
  snapshot: Snapshot,
): Snapshot | null => {
  if (!("mobileBlocks" in snapshot)) return null;
  const { mobileBlocks, ...rest } = snapshot;
  const hasLayout = (snapshot.mobileLayout?.length ?? 0) > 0;
  if (!mobileBlocks?.length || !snapshot.blocks || hasLayout)
    return rest as Snapshot;
  const result = mergeMobileWidgets(snapshot.blocks, mobileBlocks);
  return {
    ...rest,
    blocks: result.blocks,
    mobileLayout: result.mobileLayout,
  } as Snapshot;
};

const migrateSnapshots = async () => {
  const userVersions = await db
    .select({
      id: userProfileVersionsTable.id,
      snapshot: userProfileVersionsTable.snapshot,
    })
    .from(userProfileVersionsTable)
    .where(sql`${userProfileVersionsTable.snapshot} ? 'mobileBlocks'`);

  for (const version of userVersions) {
    const converted = convertSnapshot(version.snapshot);
    if (!converted) continue;
    stats.snapshots++;
    if (!apply) continue;
    backup.push({
      kind: "userVersion",
      id: version.id,
      snapshot: version.snapshot,
    });
    pendingUpdates.push(() =>
      db
        .update(userProfileVersionsTable)
        .set({ snapshot: converted })
        .where(eq(userProfileVersionsTable.id, version.id)),
    );
  }

  const spaceVersions = await db
    .select({
      id: spaceMemberProfileVersionsTable.id,
      snapshot: spaceMemberProfileVersionsTable.snapshot,
    })
    .from(spaceMemberProfileVersionsTable)
    .where(sql`${spaceMemberProfileVersionsTable.snapshot} ? 'mobileBlocks'`);

  for (const version of spaceVersions) {
    const converted = convertSnapshot(version.snapshot);
    if (!converted) continue;
    stats.snapshots++;
    if (!apply) continue;
    backup.push({
      kind: "spaceVersion",
      id: version.id,
      snapshot: version.snapshot,
    });
    pendingUpdates.push(() =>
      db
        .update(spaceMemberProfileVersionsTable)
        .set({ snapshot: converted })
        .where(eq(spaceMemberProfileVersionsTable.id, version.id)),
    );
  }
};

const writeBackup = async () => {
  if (!apply || backup.length === 0) return;
  const folder = path.join(SERVER_ROOT, "backups");
  await mkdir(folder, { recursive: true });
  const file = path.join(
    folder,
    `mobile-widgets-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  await writeFile(file, JSON.stringify(backup, null, 2));
  console.log(`Backup written to ${file}`);
};

async function main() {
  await startDatabase();
  console.log(apply ? "Applying changes." : "Dry run. Pass --apply to write.");
  await migrateSnapshots();
  await writeBackup();
  for (const update of pendingUpdates) await update();
  console.log(`Done. Version snapshots: ${stats.snapshots}.`);
}

main()
  .catch((error) => {
    console.error("Mobile widget migration failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
