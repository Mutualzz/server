import { db, storageDeletionsTable } from "@mutualzz/database";
import type { APIFileField } from "@mutualzz/types";
import { extname } from "node:path";
import { Snowflake } from "./Snowflake";

const FILE_LIFETIME_MS = 24 * 60 * 60 * 1000;

export const createFileFolder = async () => {
  const folderId = Snowflake.generate();
  await db.insert(storageDeletionsTable).values({
    folderId,
    targetType: "interaction",
    targetId: BigInt(folderId),
    nextAttemptAt: new Date(Date.now() + FILE_LIFETIME_MS),
  });
  return folderId;
};

export const isAllowedFile = (
  { original, mimetype, originalname }: Express.Multer.File,
  fileTypes: APIFileField["fileTypes"],
) => {
  const mimeType = original?.contentType ?? mimetype;
  const filename = original?.filename ?? originalname;
  return (
    !fileTypes ||
    fileTypes.some((fileType) =>
      fileType.startsWith(".")
        ? extname(filename).toLowerCase() === fileType
        : mimeType.startsWith(`${fileType}/`),
    )
  );
};
