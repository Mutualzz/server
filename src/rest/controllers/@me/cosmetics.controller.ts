import {
  cosmeticsTable,
  db,
  savedCosmeticsTable,
  spaceMembersTable,
  usersTable,
} from "@mutualzz/database";
import type { APICosmetic, APIPrivateUser } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  execNormalized,
  execNormalizedMany,
  fireAndForget,
  publicUserColumns,
  requireSpacePermissions,
  Snowflake,
} from "@mutualzz/util";
import {
  validateCosmeticAssetUpload,
  validateCosmeticCreate,
  validateCosmeticParams,
  validateCosmeticUpdate,
  validateEquippedCosmetics,
  validateSpaceCosmeticsParams,
  validateSpaceEquippedCosmetics,
} from "@mutualzz/validators";
import { and, desc, eq, sql } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import {
  applyEquipChanges,
  assertCosmeticAssetsUsable,
  assertSpecFitsKind,
  assertCosmeticsEquippable,
  broadcastEquippedMember,
  broadcastEquippedUser,
  countOwnCosmetics,
  handOverCosmetic,
  loadOwnCosmeticRow,
  MAX_COSMETICS_PER_USER,
  MAX_PUBLIC_COSMETICS_PER_USER,
  notifyCosmeticChanged,
  toAPICosmetic,
  unequipCosmetic,
} from "../../../util/cosmetics.ts";
import {
  processCosmeticImage,
  storeCosmeticAsset,
  toAPICosmeticAsset,
} from "../../../util/cosmeticAssets.ts";

export default class MeCosmeticsController {
  static async uploadAsset(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.file)
        throw new HttpException(HttpStatusCode.BadRequest, "No file uploaded");

      const { kind } = validateCosmeticAssetUpload.parse(req.body);
      const image = await processCosmeticImage(req.file, kind);
      const asset = await storeCosmeticAsset(req.user.id, image);

      res.status(HttpStatusCode.Created).json(toAPICosmeticAsset(asset));
    } catch (error) {
      next(error);
    }
  }

  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = BigInt(req.user.id);

      const [own, saved] = await Promise.all([
        execNormalizedMany<APICosmetic>(
          db.query.cosmeticsTable.findMany({
            where: eq(cosmeticsTable.authorId, userId),
            orderBy: [desc(cosmeticsTable.updatedAt)],
          }),
        ),
        db.query.savedCosmeticsTable.findMany({
          where: eq(savedCosmeticsTable.userId, userId),
          orderBy: [desc(savedCosmeticsTable.createdAt)],
          with: {
            cosmetic: { with: { author: { columns: publicUserColumns } } },
          },
        }),
      ]);

      const savedCosmetics = saved
        .map((entry) => entry.cosmetic)
        .filter((cosmetic) => cosmetic.status === "active")
        .map((cosmetic) => toAPICosmetic(cosmetic));

      res
        .status(HttpStatusCode.Success)
        .json({ cosmetics: own, saved: savedCosmetics });
    } catch (error) {
      next(error);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const body = validateCosmeticCreate.parse(req.body);

      if ((await countOwnCosmetics(user.id)) >= MAX_COSMETICS_PER_USER)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `You can have at most ${MAX_COSMETICS_PER_USER} cosmetics`,
        );

      assertSpecFitsKind(body.kind, body.spec);
      await assertCosmeticAssetsUsable(user.id, body.spec);

      const [row] = await db
        .insert(cosmeticsTable)
        .values({
          id: BigInt(Snowflake.generate()),
          authorId: BigInt(user.id),
          kind: body.kind,
          name: body.name,
          description: body.description ?? null,
          spec: body.spec,
        })
        .returning();

      if (!row)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to create cosmetic",
        );

      res.status(HttpStatusCode.Created).json(toAPICosmetic(row));
    } catch (error) {
      next(error);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const body = validateCosmeticUpdate.parse(req.body);
      const existing = await loadOwnCosmeticRow(cosmeticId, user.id);

      if (existing.status === "removed")
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This cosmetic was removed by staff",
        );

      if (body.spec) {
        assertSpecFitsKind(existing.kind, body.spec);
        await assertCosmeticAssetsUsable(user.id, body.spec, existing.spec);
      }

      const [row] = await db
        .update(cosmeticsTable)
        .set({
          ...(body.name !== undefined && { name: body.name }),
          ...(body.description !== undefined && {
            description: body.description,
          }),
          ...(body.spec !== undefined && { spec: body.spec }),
          updatedAt: new Date(),
        })
        .where(eq(cosmeticsTable.id, existing.id))
        .returning();

      if (!row)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to update cosmetic",
        );

      res.status(HttpStatusCode.Success).json(toAPICosmetic(row));

      fireAndForget(() => notifyCosmeticChanged(row));
    } catch (error) {
      next(error);
    }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const row = await loadOwnCosmeticRow(cosmeticId, req.user.id);

      await handOverCosmetic(row);

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }

  static async publish(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const existing = await loadOwnCosmeticRow(cosmeticId, user.id);

      if (existing.status === "removed")
        throw new HttpException(
          HttpStatusCode.Forbidden,
          "This cosmetic was removed by staff",
        );

      if (existing.visibility === "public") {
        res.status(HttpStatusCode.Success).json(toAPICosmetic(existing));
        return;
      }

      if (
        (await countOwnCosmetics(user.id, true)) >=
        MAX_PUBLIC_COSMETICS_PER_USER
      )
        throw new HttpException(
          HttpStatusCode.BadRequest,
          `You can publish at most ${MAX_PUBLIC_COSMETICS_PER_USER} cosmetics`,
        );

      const [row] = await db
        .update(cosmeticsTable)
        .set({
          visibility: "public",
          publishedAt: existing.publishedAt ?? new Date(),
        })
        .where(eq(cosmeticsTable.id, existing.id))
        .returning();

      res.status(HttpStatusCode.Success).json(toAPICosmetic(row ?? existing));
    } catch (error) {
      next(error);
    }
  }

  static async unpublish(req: Request, res: Response, next: NextFunction) {
    try {
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const existing = await loadOwnCosmeticRow(cosmeticId, req.user.id);

      const [row] = await db
        .update(cosmeticsTable)
        .set({ visibility: "private" })
        .where(eq(cosmeticsTable.id, existing.id))
        .returning();

      res.status(HttpStatusCode.Success).json(toAPICosmetic(row ?? existing));
    } catch (error) {
      next(error);
    }
  }

  static async save(req: Request, res: Response, next: NextFunction) {
    try {
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const userId = BigInt(req.user.id);

      const cosmetic = await db.query.cosmeticsTable.findFirst({
        where: and(
          eq(cosmeticsTable.id, BigInt(cosmeticId)),
          eq(cosmeticsTable.visibility, "public"),
          eq(cosmeticsTable.status, "active"),
        ),
      });

      if (!cosmetic)
        throw new HttpException(HttpStatusCode.NotFound, "Cosmetic not found");

      if (cosmetic.authorId === userId)
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "You can't save your own cosmetic",
        );

      await db.transaction(async (transaction) => {
        const inserted = await transaction
          .insert(savedCosmeticsTable)
          .values({ userId, cosmeticId: cosmetic.id })
          .onConflictDoNothing()
          .returning({ cosmeticId: savedCosmeticsTable.cosmeticId });

        if (inserted.length)
          await transaction
            .update(cosmeticsTable)
            .set({ useCount: sql`${cosmeticsTable.useCount} + 1` })
            .where(eq(cosmeticsTable.id, cosmetic.id));
      });

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }

  static async unsave(req: Request, res: Response, next: NextFunction) {
    try {
      const { cosmeticId } = validateCosmeticParams.parse(req.params);
      const userId = BigInt(req.user.id);

      const removed = await db.transaction(async (transaction) => {
        const deleted = await transaction
          .delete(savedCosmeticsTable)
          .where(
            and(
              eq(savedCosmeticsTable.userId, userId),
              eq(savedCosmeticsTable.cosmeticId, BigInt(cosmeticId)),
            ),
          )
          .returning({ cosmeticId: savedCosmeticsTable.cosmeticId });

        if (!deleted.length) return null;

        const [cosmetic] = await transaction
          .update(cosmeticsTable)
          .set({
            useCount: sql`greatest(${cosmeticsTable.useCount} - 1, 0)`,
          })
          .where(eq(cosmeticsTable.id, BigInt(cosmeticId)))
          .returning({ kind: cosmeticsTable.kind });

        return cosmetic ?? null;
      });

      if (removed) await unequipCosmetic(userId, removed.kind, cosmeticId);

      res.status(HttpStatusCode.NoContent).send();
    } catch (error) {
      next(error);
    }
  }

  static async equip(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const changes = validateEquippedCosmetics.parse(req.body);

      await assertCosmeticsEquippable(user.id, changes);

      const current = await db.query.usersTable.findFirst({
        columns: { equippedCosmetics: true },
        where: eq(usersTable.id, BigInt(user.id)),
      });

      const equippedCosmetics = applyEquipChanges(
        current?.equippedCosmetics,
        changes,
        { space: false },
      );

      const updatedUser = await execNormalized<APIPrivateUser | null>(
        db
          .update(usersTable)
          .set({ equippedCosmetics })
          .where(eq(usersTable.id, BigInt(user.id)))
          .returning()
          .then((rows) => rows[0] ?? null),
      );

      if (!updatedUser)
        throw new HttpException(
          HttpStatusCode.InternalServerError,
          "Failed to equip cosmetics",
        );

      res.status(HttpStatusCode.Success).json({ equippedCosmetics });

      fireAndForget(() => broadcastEquippedUser(updatedUser));
    } catch (error) {
      next(error);
    }
  }

  static async equipSpace(req: Request, res: Response, next: NextFunction) {
    try {
      const { user } = req;
      const { spaceId } = validateSpaceCosmeticsParams.parse(req.params);
      const changes = validateSpaceEquippedCosmetics.parse(req.body);

      await requireSpacePermissions({ spaceId, userId: user.id, needed: [] });
      await assertCosmeticsEquippable(user.id, changes);

      const memberFilter = and(
        eq(spaceMembersTable.spaceId, BigInt(spaceId)),
        eq(spaceMembersTable.userId, BigInt(user.id)),
      );

      const current = await db.query.spaceMembersTable.findFirst({
        columns: { equippedCosmetics: true },
        where: memberFilter,
      });

      if (!current)
        throw new HttpException(HttpStatusCode.NotFound, "Member not found");

      const equippedCosmetics = applyEquipChanges(
        current.equippedCosmetics,
        changes,
        { space: true },
      );

      await db
        .update(spaceMembersTable)
        .set({ equippedCosmetics })
        .where(memberFilter);

      const member = await broadcastEquippedMember(spaceId, user.id);

      res.status(HttpStatusCode.Success).json({ equippedCosmetics, member });
    } catch (error) {
      next(error);
    }
  }
}
