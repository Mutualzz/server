import { cosmeticAssetsTable, db } from "@mutualzz/database";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  validateCdnCosmeticAssetParams,
  validateCdnCosmeticAssetQuery,
} from "@mutualzz/validators";
import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { streamObject } from "./profiles.controller";

const ASSET_CACHE_CONTROL = "public, max-age=3600";

const staticAssetKey = (storageKey: string) =>
  storageKey.replace(/\.(gif|webp|png)$/, ".static.png");

export default class CosmeticsController {
  static async getAsset(req: Request, res: Response, next: NextFunction) {
    try {
      const { assetId } = validateCdnCosmeticAssetParams.parse(req.params);
      const query = validateCdnCosmeticAssetQuery.parse(req.query);

      const asset = await db.query.cosmeticAssetsTable.findFirst({
        columns: { storageKey: true, contentType: true, animated: true },
        where: eq(cosmeticAssetsTable.id, BigInt(assetId)),
      });

      if (!asset)
        throw new HttpException(HttpStatusCode.NotFound, "Image not found");

      if (query.static && asset.animated) {
        await streamObject(
          staticAssetKey(asset.storageKey),
          res,
          "image/png",
          ASSET_CACHE_CONTROL,
        );
        return;
      }

      await streamObject(
        asset.storageKey,
        res,
        asset.contentType,
        ASSET_CACHE_CONTROL,
      );
    } catch (error) {
      next(error);
    }
  }
}
