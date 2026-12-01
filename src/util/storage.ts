import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { bucketName, s3Client } from "./S3.ts";

export const deleteStoragePrefix = async (prefix: string) => {
  let continuationToken: string | undefined;

  do {
    const listing = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );

    const objects = (listing.Contents ?? []).flatMap((object) =>
      object.Key ? [{ Key: object.Key }] : [],
    );

    if (objects.length > 0) {
      const result = await s3Client.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: { Objects: objects, Quiet: true },
        }),
      );

      if (result.Errors?.length)
        throw new Error(
          `Failed to delete ${result.Errors.length} files in ${prefix}: ${result.Errors[0].Message ?? result.Errors[0].Code}`,
        );
    }

    continuationToken = listing.IsTruncated
      ? listing.NextContinuationToken
      : undefined;
  } while (continuationToken);
};
