import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { cosmeticAssetsTable, cosmeticsTable, db } from "@mutualzz/database";
import type {
  APICosmeticAsset,
  APICosmeticSpec,
  CosmeticKind,
} from "@mutualzz/types";
import {
  COSMETIC_IMAGE_SIZES,
  COSMETIC_IMAGE_TYPES,
  HttpException,
  HttpStatusCode,
  MAX_COSMETIC_IMAGE_BYTES,
} from "@mutualzz/types";
import {
  bucketName,
  generateHash,
  normalizeJSON,
  s3Client,
  Snowflake,
} from "@mutualzz/util";
import { Logger } from "@mutualzz/logger";
import { CronJob } from "cron";
import { and, count, eq, inArray, lt, sql } from "drizzle-orm";
import sharp from "sharp";

const logger = new Logger({ tag: "CosmeticAssets" });

export const MAX_COSMETIC_ASSETS_PER_USER = 200;
const UNUSED_ASSET_GRACE_MS = 24 * 60 * 60 * 1000;
const SWEEP_BATCH_SIZE = 200;

const ASPECT_TOLERANCE = 0.02;

type CosmeticImageType = (typeof COSMETIC_IMAGE_TYPES)[number];

const IMAGE_EXTENSIONS: Record<CosmeticImageType, string> = {
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

export type CosmeticAssetRow = typeof cosmeticAssetsTable.$inferSelect;

interface ProcessedCosmeticImage {
  buffer: Buffer;
  staticBuffer: Buffer | null;
  contentType: CosmeticImageType;
  width: number;
  height: number;
  animated: boolean;
}

const isCosmeticImageType = (value: string): value is CosmeticImageType =>
  (COSMETIC_IMAGE_TYPES as readonly string[]).includes(value);

export const staticAssetKey = (storageKey: string) =>
  storageKey.replace(/\.(gif|webp|png)$/, ".static.png");

export const toAPICosmeticAsset = (row: CosmeticAssetRow): APICosmeticAsset => {
  const { storageKey: _storageKey, size: _size, ...rest } = row;
  return normalizeJSON(rest) as unknown as APICosmeticAsset;
};

const targetHeightFor = (kind: CosmeticKind, width: number, height: number) => {
  const target = COSMETIC_IMAGE_SIZES[kind];
  const scaledHeight = Math.round((height * target.width) / width);

  if (target.maxHeight) {
    if (scaledHeight > target.maxHeight)
      throw new HttpException(
        HttpStatusCode.BadRequest,
        `This image is too tall. Keep it at most ${target.maxHeight} px tall at ${target.width} px wide`,
      );
    return scaledHeight;
  }

  const expectedRatio = target.width / target.height;
  if (
    Math.abs(width / height - expectedRatio) >
    ASPECT_TOLERANCE * expectedRatio
  )
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `The image must be ${target.width}×${target.height} px or the same shape`,
    );

  return target.height;
};

export const processCosmeticImage = async (
  file: Express.Multer.File,
  kind: CosmeticKind,
): Promise<ProcessedCosmeticImage> => {
  if (!isCosmeticImageType(file.mimetype))
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "Use a PNG, GIF or WebP image",
    );

  if (file.size > MAX_COSMETIC_IMAGE_BYTES)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `The image must be ${MAX_COSMETIC_IMAGE_BYTES / 1024 / 1024} MB or smaller`,
    );

  const contentType = file.mimetype;
  const metadata = await sharp(file.buffer, { animated: true })
    .metadata()
    .catch(() => null);

  if (!metadata?.width || !metadata.height)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      "This file is not a valid image",
    );

  const frameHeight = metadata.pageHeight ?? metadata.height;
  const animated = contentType !== "image/png" && (metadata.pages ?? 1) > 1;
  const target = COSMETIC_IMAGE_SIZES[kind];

  if (metadata.width < target.width / 2)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `The image must be at least ${target.width / 2} px wide`,
    );

  const width = target.width;
  const height = targetHeightFor(kind, metadata.width, frameHeight);

  const resized = sharp(file.buffer, { animated }).resize(width, height, {
    fit: "fill",
  });

  const buffer = await (
    contentType === "image/gif"
      ? resized.gif()
      : contentType === "image/webp"
        ? resized.webp({ quality: 90, loop: 0 })
        : resized.png({ compressionLevel: 9 })
  ).toBuffer();

  const staticBuffer = animated
    ? await sharp(file.buffer)
        .resize(width, height, { fit: "fill" })
        .png({ compressionLevel: 9 })
        .toBuffer()
    : null;

  return { buffer, staticBuffer, contentType, width, height, animated };
};

const putObject = async (key: string, body: Buffer, contentType: string) => {
  try {
    await s3Client.send(
      new HeadObjectCommand({ Bucket: bucketName, Key: key }),
    );
  } catch {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }
};

const copyObject = (fromKey: string, toKey: string) =>
  s3Client.send(
    new CopyObjectCommand({
      Bucket: bucketName,
      CopySource: `${bucketName}/${fromKey}`,
      Key: toKey,
    }),
  );

const findOwnedAssetByKey = (ownerId: bigint, storageKey: string) =>
  db.query.cosmeticAssetsTable.findFirst({
    where: and(
      eq(cosmeticAssetsTable.ownerId, ownerId),
      eq(cosmeticAssetsTable.storageKey, storageKey),
    ),
  });

export const storeCosmeticAsset = async (
  userId: string,
  image: ProcessedCosmeticImage,
) => {
  const ownerId = BigInt(userId);
  const hash = generateHash(image.buffer, false);
  const storageKey = `cosmetics/${userId}/${hash}.${IMAGE_EXTENSIONS[image.contentType]}`;

  const existing = await findOwnedAssetByKey(ownerId, storageKey);
  if (existing) return existing;

  const [{ total }] = await db
    .select({ total: count() })
    .from(cosmeticAssetsTable)
    .where(eq(cosmeticAssetsTable.ownerId, ownerId));

  if (total >= MAX_COSMETIC_ASSETS_PER_USER)
    throw new HttpException(
      HttpStatusCode.BadRequest,
      `You can upload up to ${MAX_COSMETIC_ASSETS_PER_USER} cosmetic images`,
    );

  await putObject(storageKey, image.buffer, image.contentType);
  if (image.staticBuffer)
    await putObject(
      staticAssetKey(storageKey),
      image.staticBuffer,
      "image/png",
    );

  const [row] = await db
    .insert(cosmeticAssetsTable)
    .values({
      id: BigInt(Snowflake.generate()),
      ownerId,
      storageKey,
      contentType: image.contentType,
      width: image.width,
      height: image.height,
      animated: image.animated,
      size: image.buffer.byteLength,
    })
    .returning();

  if (!row)
    throw new HttpException(
      HttpStatusCode.InternalServerError,
      "Failed to save the image",
    );

  return row;
};

export const copyCosmeticAssetsForOwner = async (
  spec: APICosmeticSpec,
  ownerId: bigint,
): Promise<APICosmeticSpec> => {
  const assetIds = [
    ...new Set(
      spec.layers.flatMap((layer) =>
        layer.type === "image" ? [BigInt(layer.assetId)] : [],
      ),
    ),
  ];

  if (!assetIds.length) return spec;

  const sources = await db
    .select()
    .from(cosmeticAssetsTable)
    .where(inArray(cosmeticAssetsTable.id, assetIds));

  const replacements = new Map<string, string>();

  for (const source of sources) {
    if (source.ownerId === ownerId) continue;

    const fileName = source.storageKey.split("/").at(-1);
    if (!fileName) continue;

    const storageKey = `cosmetics/${ownerId}/${fileName}`;
    let copy = await findOwnedAssetByKey(ownerId, storageKey);

    if (!copy) {
      await copyObject(source.storageKey, storageKey);
      if (source.animated)
        await copyObject(
          staticAssetKey(source.storageKey),
          staticAssetKey(storageKey),
        );

      [copy] = await db
        .insert(cosmeticAssetsTable)
        .values({
          ...source,
          id: BigInt(Snowflake.generate()),
          ownerId,
          storageKey,
          createdAt: new Date(),
        })
        .returning();
    }

    if (copy) replacements.set(source.id.toString(), copy.id.toString());
  }

  if (!replacements.size) return spec;

  return {
    ...spec,
    layers: spec.layers.map((layer) =>
      layer.type === "image" && replacements.has(layer.assetId)
        ? {
            ...layer,
            assetId: replacements.get(layer.assetId) ?? layer.assetId,
          }
        : layer,
    ),
  };
};

const isReferencedByCosmetic = (activeOnly: boolean) =>
  sql`EXISTS (SELECT 1 FROM ${cosmeticsTable}, jsonb_array_elements(${cosmeticsTable.spec}->'layers') AS layer WHERE layer->>'type' = 'image' AND layer->>'assetId' = ${cosmeticAssetsTable.id}::text${activeOnly ? sql` AND ${cosmeticsTable.status} = 'active'` : sql``})`;

const deleteObjectQuietly = async (key: string) => {
  try {
    await s3Client.send(
      new DeleteObjectCommand({ Bucket: bucketName, Key: key }),
    );
  } catch (error) {
    logger.warn(`Failed to delete cosmetic asset object ${key}`, error);
  }
};

const deleteCosmeticAssets = async (assets: CosmeticAssetRow[]) => {
  if (!assets.length) return;

  await Promise.all(
    assets.flatMap((asset) => [
      deleteObjectQuietly(asset.storageKey),
      ...(asset.animated
        ? [deleteObjectQuietly(staticAssetKey(asset.storageKey))]
        : []),
    ]),
  );

  await db.delete(cosmeticAssetsTable).where(
    inArray(
      cosmeticAssetsTable.id,
      assets.map((asset) => asset.id),
    ),
  );
};

export const deleteTakenDownCosmeticAssets = async (spec: APICosmeticSpec) => {
  const assetIds = [
    ...new Set(
      spec.layers.flatMap((layer) =>
        layer.type === "image" ? [BigInt(layer.assetId)] : [],
      ),
    ),
  ];

  if (!assetIds.length) return;

  const unusedAssets = await db
    .select()
    .from(cosmeticAssetsTable)
    .where(
      and(
        inArray(cosmeticAssetsTable.id, assetIds),
        sql`NOT ${isReferencedByCosmetic(true)}`,
      ),
    );

  await deleteCosmeticAssets(unusedAssets);
};

export const sweepUnusedCosmeticAssets = async () => {
  const cutoff = new Date(Date.now() - UNUSED_ASSET_GRACE_MS);
  const unusedAssets = await db
    .select()
    .from(cosmeticAssetsTable)
    .where(
      and(
        lt(cosmeticAssetsTable.createdAt, cutoff),
        sql`NOT ${isReferencedByCosmetic(false)}`,
      ),
    )
    .limit(SWEEP_BATCH_SIZE);

  await deleteCosmeticAssets(unusedAssets);
  if (unusedAssets.length)
    logger.info(`Swept ${unusedAssets.length} unused cosmetic images`);
};

export function startUnusedCosmeticAssetSweep() {
  new CronJob(
    "17 * * * *",
    () => {
      void sweepUnusedCosmeticAssets().catch((error) =>
        logger.warn("Unused cosmetic asset sweep failed", error),
      );
    },
    null,
    true,
    "UTC",
  );
}
