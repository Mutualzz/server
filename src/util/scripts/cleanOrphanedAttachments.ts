import "dotenv/config";

import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  allowLongStatements,
  closeDatabase,
  db,
  messagesTable,
  postsTable,
  reportsTable,
  scheduledMessagesTable,
  startDatabase,
  storageDeletionsTable,
} from "@mutualzz/database";
import { sql } from "drizzle-orm";
import { readFile, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { createConcurrencyLimit } from "../concurrencyLimit";
import { bucketName, s3Client } from "../S3";
import { deleteStoragePrefix } from "../storage";

interface OrphanedFolder {
  id: string;
  files: number;
  bytes: number;
  newestFile: string;
}

interface OrphanReport {
  createdAt: string;
  bucket: string;
  database: string;
  folders: OrphanedFolder[];
}

const ATTACHMENT_KEY = /^attachments\/(\d{1,19})\/.+/;
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
const CONCURRENT_DELETIONS = 5;
const LARGEST_SHOWN = 10;
const DEFAULT_REPORT = path.join(tmpdir(), "mutualzz-orphaned-attachments.json");

const argumentAfter = (flag: string) => {
  const flagIndex = process.argv.indexOf(flag);
  return flagIndex === -1 ? undefined : process.argv[flagIndex + 1];
};

const apply = process.argv.includes("--apply");
const reportPath = argumentAfter("--report") ?? DEFAULT_REPORT;

const databaseName = () => {
  const { host, pathname } = new URL(process.env.DATABASE ?? "");
  return `${host}${pathname}`;
};

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const listFolders = async () => {
  const folders = new Map<string, OrphanedFolder>();
  const unknownKeys: string[] = [];
  let continuationToken: string | undefined;

  do {
    const listing = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: "attachments/",
        ContinuationToken: continuationToken,
      }),
    );

    for (const { Key, Size, LastModified } of listing.Contents ?? []) {
      if (!Key) continue;

      const id = ATTACHMENT_KEY.exec(Key)?.[1];
      if (!id) {
        unknownKeys.push(Key);
        continue;
      }

      const modifiedAt = (LastModified ?? new Date()).toISOString();
      const folder = folders.get(id) ?? {
        id,
        files: 0,
        bytes: 0,
        newestFile: modifiedAt,
      };
      folder.files++;
      folder.bytes += Size ?? 0;
      if (modifiedAt > folder.newestFile) folder.newestFile = modifiedAt;
      folders.set(id, folder);
    }

    continuationToken = listing.IsTruncated
      ? listing.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return { folders, unknownKeys };
};

const loadUsedFolders = () =>
  db.transaction(async (tx) => {
    await allowLongStatements(tx);

    const { rows: content } = await tx.execute(sql`
      select
        exists (select 1 from ${messagesTable}) as "hasMessages",
        exists (select 1 from ${postsTable}) as "hasPosts"
    `);
    if (!content[0]?.hasMessages || !content[0]?.hasPosts)
      throw new Error("This database has no messages or no posts");

    const { rows } = await tx.execute<{ folder: string }>(sql`
      select id::text as folder from ${messagesTable}
      union
      select id::text from ${postsTable}
      union
      select id::text from ${scheduledMessagesTable}
      union
      select (regexp_matches(attachments::text, '/attachments/([0-9]{1,19})/', 'g'))[1]
      from ${messagesTable} where attachments <> '[]'::jsonb
      union
      select (regexp_matches(embeds::text, '/attachments/([0-9]{1,19})/', 'g'))[1]
      from ${messagesTable} where embeds <> '[]'::jsonb
      union
      select (regexp_matches(attachments::text || embeds::text, '/attachments/([0-9]{1,19})/', 'g'))[1]
      from ${postsTable}
      where attachments <> '[]'::jsonb or embeds <> '[]'::jsonb
      union
      select (regexp_matches(attachments::text, '/attachments/([0-9]{1,19})/', 'g'))[1]
      from ${scheduledMessagesTable} where attachments <> '[]'::jsonb
      union
      select "folderId" from ${storageDeletionsTable}
      union
      select "targetId"::text from ${reportsTable}
      where status = 'pending' and "targetType" in ('message', 'post')
    `);

    return new Set(rows.map(({ folder }) => folder));
  });

const isOldEnough = ({ newestFile }: OrphanedFolder) =>
  Date.parse(newestFile) < Date.now() - MIN_AGE_MS;

const findOrphans = async () => {
  const { folders, unknownKeys } = await listFolders();
  const usedFolders = await loadUsedFolders();

  const orphans = [...folders.values()].filter(
    (folder) => !usedFolders.has(folder.id) && isOldEnough(folder),
  );

  return { orphans, folderCount: folders.size, unknownKeys };
};

const totals = (folders: OrphanedFolder[]) => ({
  files: folders.reduce((sum, folder) => sum + folder.files, 0),
  bytes: folders.reduce((sum, folder) => sum + folder.bytes, 0),
});

const listOrphans = async () => {
  const { orphans, folderCount, unknownKeys } = await findOrphans();
  const { files, bytes } = totals(orphans);

  const report: OrphanReport = {
    createdAt: new Date().toISOString(),
    bucket: bucketName,
    database: databaseName(),
    folders: orphans,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2));

  console.log(
    `Orphaned: ${orphans.length} of ${folderCount} folders, ${files} files, ${megabytes(bytes)}.`,
  );
  if (unknownKeys.length > 0)
    console.log(
      `Left alone, unexpected names: ${unknownKeys.length} files (first: ${unknownKeys[0]}).`,
    );

  const largest = orphans
    .toSorted((first, second) => second.bytes - first.bytes)
    .slice(0, LARGEST_SHOWN);
  for (const folder of largest)
    console.log(
      `  ${folder.id}: ${folder.files} files, ${megabytes(folder.bytes)}, ${folder.newestFile}`,
    );

  console.log(`Nothing was deleted. Full list: ${reportPath}`);
  console.log("Run again with --apply to delete what is in that list.");
};

const deleteOrphans = async () => {
  const report = JSON.parse(await readFile(reportPath, "utf8")) as OrphanReport;

  if (report.bucket !== bucketName || report.database !== databaseName())
    throw new Error(
      `This list is for ${report.bucket} and ${report.database}, not ${bucketName} and ${databaseName()}`,
    );

  const { orphans } = await findOrphans();
  const listedIds = new Set(report.folders.map(({ id }) => id));
  const confirmed = orphans.filter(({ id }) => listedIds.has(id));
  const { files, bytes } = totals(confirmed);

  console.log(
    `Deleting ${confirmed.length} of ${report.folders.length} listed folders (${files} files, ${megabytes(bytes)}). The rest are in use or already gone.`,
  );

  const limitDeletions = createConcurrencyLimit(CONCURRENT_DELETIONS);
  let deletedCount = 0;

  await Promise.all(
    confirmed.map(({ id }) =>
      limitDeletions(async () => {
        try {
          await deleteStoragePrefix(`attachments/${id}/`);
          deletedCount++;
        } catch (error) {
          process.exitCode = 1;
          console.error(`Failed to delete folder ${id}:`, error);
        }
      }),
    ),
  );

  console.log(`Deleted ${deletedCount} folders.`);
};

async function main() {
  console.log(
    `${apply ? "Deleting" : "Listing"} orphaned attachments in bucket ${bucketName}, database ${databaseName()}.`,
  );
  await startDatabase();
  await (apply ? deleteOrphans() : listOrphans());
}

main()
  .catch((error) => {
    console.error("Cleaning orphaned attachments failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
