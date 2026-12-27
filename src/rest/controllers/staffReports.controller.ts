import { deleteCache, invalidateCache } from "@mutualzz/cache";
import {
  cosmeticsTable,
  db,
  fontsTable,
  messagesTable,
  postCommentsTable,
  postsTable,
  reportsTable,
  spacesTable,
  staffActionsTable,
  themesTable,
} from "@mutualzz/database";
import type {
  APIMessage,
  APIPost,
  APIPostComment,
  APIReport,
  APIReportContent,
  APIReportContentUser,
  APIReportDetail,
  APIReportSpaceContent,
  StaffActionType,
} from "@mutualzz/types";
import { VoiceRemote } from "@mutualzz/gateway";
import { ChannelType, HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  applySpaceLockdown,
  attachMemberCounts,
  deleteSpaceAsStaff,
  emitEvent,
  execNormalized,
  execNormalizedMany,
  fireAndForgetAll,
  formatStaffReportActionReason,
  getFriendIds,
  getTheme,
  normalizeJSON,
  publicUserColumns,
  requireStaff,
  resolveUserIdentifier,
  Snowflake,
} from "@mutualzz/util";
import { isChannelNsfwLocked } from "@mutualzz/util/nsfw";
import {
  removeAttachmentByStaff,
  removeEmbedByStaff,
  setChannelNsfwByStaff,
  setPostNsfwByStaff,
  setSpaceNsfwByStaff,
} from "@mutualzz/util/nsfwScan/staffActions";
import {
  validateStaffNsfwBody,
  validateStaffReportParams,
  validateStaffReportRemoveMediaBody,
  validateStaffReportsQuery,
  validateStaffReportTakedownBody,
  validateStaffReportUpdateBody,
} from "@mutualzz/validators";
import { and, asc, desc, eq, gt, lt } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { toAPIFont } from "../../util/fontRows.ts";
import { notifyCosmeticRemoved, toAPICosmetic } from "../../util/cosmetics.ts";
import { notifyThemeChanged } from "../../util/themeSharing.ts";
import { dropFontFromThemes } from "../../util/themeFontRemoval.ts";

const MESSAGE_CONTEXT_LIMIT = 3;

const reportUserColumns = {
  id: true,
  username: true,
  globalName: true,
  avatar: true,
} as const;

const messageWith = {
  author: { columns: publicUserColumns },
} as const;

async function loadReport(reportId: string) {
  const report = await execNormalized<APIReport>(
    db.query.reportsTable.findFirst({
      where: eq(reportsTable.id, BigInt(reportId)),
      with: {
        reporter: { columns: reportUserColumns },
        reviewedBy: { columns: reportUserColumns },
      },
    }),
  );

  return report;
}

async function requireReport(reportId: string) {
  const report = await db.query.reportsTable.findFirst({
    where: eq(reportsTable.id, BigInt(reportId)),
  });
  if (!report)
    throw new HttpException(HttpStatusCode.NotFound, "Report not found");
  return report;
}

async function loadReportContent(
  targetType: APIReport["targetType"],
  targetId: bigint,
): Promise<APIReportContent> {
  switch (targetType) {
    case "message": {
      const reported = await execNormalized<APIMessage>(
        db.query.messagesTable.findFirst({
          where: eq(messagesTable.id, targetId),
          with: {
            ...messageWith,
            channel: {
              columns: {
                id: true,
                type: true,
                spaceId: true,
                nsfw: true,
                flags: true,
              },
            },
          },
        }),
      );

      if (!reported) {
        return {
          type: "unavailable",
          message: "This message was deleted or is no longer available",
        };
      }

      const [before, after] = await Promise.all([
        execNormalizedMany<APIMessage>(
          db.query.messagesTable.findMany({
            where: and(
              eq(messagesTable.channelId, BigInt(reported.channelId)),
              lt(messagesTable.id, BigInt(reported.id)),
            ),
            orderBy: desc(messagesTable.id),
            limit: MESSAGE_CONTEXT_LIMIT,
            with: messageWith,
          }),
        ),
        execNormalizedMany<APIMessage>(
          db.query.messagesTable.findMany({
            where: and(
              eq(messagesTable.channelId, BigInt(reported.channelId)),
              gt(messagesTable.id, BigInt(reported.id)),
            ),
            orderBy: asc(messagesTable.id),
            limit: MESSAGE_CONTEXT_LIMIT,
            with: messageWith,
          }),
        ),
      ]);

      const channelType = reported.channel?.type ?? ChannelType.Text;
      const isDirectMessage =
        channelType === ChannelType.DM || channelType === ChannelType.GroupDM;

      const reportedChannel = reported.channel as
        | { nsfw?: boolean; flags?: string | bigint }
        | undefined;

      return {
        type: "message",
        data: {
          reported,
          context: [...before.reverse(), reported, ...after],
          channelType,
          isDirectMessage,
          channelNsfw: Boolean(reportedChannel?.nsfw),
          channelNsfwLocked: isChannelNsfwLocked(reportedChannel?.flags),
        },
      };
    }
    case "post": {
      const post = await execNormalized<APIPost>(
        db.query.postsTable.findFirst({
          where: eq(postsTable.id, targetId),
          with: { author: { columns: publicUserColumns } },
        }),
      );

      if (!post) {
        return {
          type: "unavailable",
          message: "This post was deleted or is no longer available",
        };
      }

      return { type: "post", data: { post } };
    }
    case "comment": {
      const comment = await execNormalized<APIPostComment>(
        db.query.postCommentsTable.findFirst({
          where: eq(postCommentsTable.id, targetId),
          with: { author: { columns: publicUserColumns } },
        }),
      );

      if (!comment) {
        return {
          type: "unavailable",
          message: "This comment was deleted or is no longer available",
        };
      }

      return { type: "comment", data: { comment } };
    }
    case "user": {
      const user = await resolveUserIdentifier(targetId.toString());

      if (!user) {
        return {
          type: "unavailable",
          message: "This user account is no longer available",
        };
      }

      return {
        type: "user",
        data: {
          user: {
            id: user.id,
            username: user.username,
            globalName: user.globalName,
            avatar: user.avatar,
          },
        },
      };
    }
    case "space": {
      const space = await execNormalized<APIReportSpaceContent["space"]>(
        db.query.spacesTable.findFirst({
          where: eq(spacesTable.id, targetId),
          columns: {
            id: true,
            name: true,
            description: true,
            icon: true,
            ownerId: true,
            memberCount: true,
            flags: true,
            nsfw: true,
            createdAt: true,
          },
          with: {
            owner: { columns: reportUserColumns },
          },
        }),
      );

      if (!space) {
        return {
          type: "unavailable",
          message: "This space was deleted or is no longer available",
        };
      }

      const [countedSpace] = await attachMemberCounts([space]);
      return { type: "space", data: { space: countedSpace } };
    }
    case "theme": {
      const theme = await getTheme(targetId.toString());

      if (!theme) {
        return {
          type: "unavailable",
          message: "This theme was deleted or is no longer available",
        };
      }

      return { type: "theme", data: { theme } };
    }
    case "font": {
      const font = await db.query.fontsTable.findFirst({
        where: eq(fontsTable.id, targetId),
        with: { owner: { columns: reportUserColumns } },
      });

      if (!font) {
        return {
          type: "unavailable",
          message: "This font was deleted or is no longer available",
        };
      }

      const { owner, ...fontRow } = font;
      return {
        type: "font",
        data: {
          font: toAPIFont(fontRow),
          owner: owner
            ? (normalizeJSON(owner) as unknown as APIReportContentUser)
            : null,
        },
      };
    }
    case "cosmetic": {
      const cosmetic = await db.query.cosmeticsTable.findFirst({
        where: eq(cosmeticsTable.id, targetId),
        with: { author: { columns: reportUserColumns } },
      });

      if (!cosmetic) {
        return {
          type: "unavailable",
          message: "This cosmetic was deleted or is no longer available",
        };
      }

      const { author, ...cosmeticRow } = cosmetic;
      return {
        type: "cosmetic",
        data: {
          cosmetic: toAPICosmetic(cosmeticRow),
          author: author
            ? (normalizeJSON(author) as unknown as APIReportContentUser)
            : null,
        },
      };
    }
  }
}

function getAuditTargetId(content: APIReportContent): bigint | null {
  switch (content.type) {
    case "message":
      return content.data.reported.authorId
        ? BigInt(content.data.reported.authorId)
        : null;
    case "post":
      return content.data.post.authorId
        ? BigInt(content.data.post.authorId)
        : null;
    case "comment":
      return content.data.comment.authorId
        ? BigInt(content.data.comment.authorId)
        : null;
    case "user":
      return BigInt(content.data.user.id);
    case "space":
      return BigInt(content.data.space.ownerId);
    case "theme":
      return content.data.theme.authorId
        ? BigInt(content.data.theme.authorId)
        : null;
    case "font":
      return BigInt(content.data.font.ownerId);
    case "cosmetic":
      return BigInt(content.data.cosmetic.authorId);
    case "unavailable":
      return null;
  }
}

async function logReportView(
  actorId: string,
  reportId: string,
  content: APIReportContent,
) {
  await db.insert(staffActionsTable).values({
    id: BigInt(Snowflake.generate()),
    actorId: BigInt(actorId),
    targetId: getAuditTargetId(content),
    action: "report.view" satisfies StaffActionType,
    reason: `Report ${reportId}`,
  });
}

export default class StaffReportsController {
  static async list(req: Request, res: Response, next: NextFunction) {
    try {
      requireStaff(req.user);

      const { status, targetType, before, limit } =
        validateStaffReportsQuery.parse(req.query);

      const conditions = [];
      if (status) conditions.push(eq(reportsTable.status, status));
      if (targetType) conditions.push(eq(reportsTable.targetType, targetType));
      if (before) conditions.push(lt(reportsTable.id, BigInt(before)));

      const reports = await execNormalizedMany<APIReport>(
        db.query.reportsTable.findMany({
          where: conditions.length ? and(...conditions) : undefined,
          orderBy: desc(reportsTable.createdAt),
          limit,
          with: {
            reporter: { columns: reportUserColumns },
            reviewedBy: { columns: reportUserColumns },
          },
        }),
      );

      res.status(HttpStatusCode.Success).json(reports);
    } catch (err) {
      next(err);
    }
  }

  static async getDetail(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);
      const { reportId } = validateStaffReportParams.parse(req.params);

      const report = await loadReport(reportId);

      if (!report)
        throw new HttpException(HttpStatusCode.NotFound, "Report not found");

      const content = await loadReportContent(
        report.targetType,
        BigInt(report.targetId),
      );

      await logReportView(actor.id, reportId, content);

      const detail: APIReportDetail = {
        ...report,
        content,
      };

      res.status(HttpStatusCode.Success).json(detail);
    } catch (err) {
      next(err);
    }
  }

  static async updateStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);

      const { reportId } = validateStaffReportParams.parse(req.params);
      const { status } = validateStaffReportUpdateBody.parse(req.body);

      const updated = await db
        .update(reportsTable)
        .set({
          status,
          reviewedById: BigInt(actor.id),
          reviewedAt: new Date(),
        })
        .where(eq(reportsTable.id, BigInt(reportId)))
        .returning()
        .then((rows) => (rows.length ? rows[0] : null));

      if (!updated)
        throw new HttpException(HttpStatusCode.NotFound, "Report not found");

      const report = await loadReport(reportId);

      res.status(HttpStatusCode.Success).json(report);
    } catch (err) {
      next(err);
    }
  }

  static async lockdown(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);

      const { reportId } = validateStaffReportParams.parse(req.params);
      const { reason } = validateStaffReportTakedownBody.parse(req.body);

      const report = await db.query.reportsTable.findFirst({
        where: eq(reportsTable.id, BigInt(reportId)),
      });

      if (!report)
        throw new HttpException(HttpStatusCode.NotFound, "Report not found");

      if (report.targetType !== "space")
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Only space reports can be locked down",
        );

      const takedownReason = formatStaffReportActionReason(report, reason);

      await applySpaceLockdown(
        report.targetId.toString(),
        actor.id,
        takedownReason,
      );
      void VoiceRemote.scheduleVoiceRecheck(report.targetId.toString());

      await db
        .update(reportsTable)
        .set({
          status: "actioned",
          reviewedById: BigInt(actor.id),
          reviewedAt: new Date(),
        })
        .where(eq(reportsTable.id, BigInt(reportId)));

      const updated = await loadReport(reportId);

      res.status(HttpStatusCode.Success).json({
        report: updated,
        contentRemoved: false,
      });
    } catch (err) {
      next(err);
    }
  }

  static async setNsfw(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);
      const { reportId } = validateStaffReportParams.parse(req.params);
      const body = validateStaffNsfwBody.parse(req.body);
      const report = await requireReport(reportId);
      const change = {
        nsfw: body.nsfw,
        locked: body.locked,
        actorId: actor.id,
        reason: formatStaffReportActionReason(report, body.reason),
      };

      if (report.targetType === "post") {
        await setPostNsfwByStaff(report.targetId.toString(), change);
      } else if (report.targetType === "space") {
        await setSpaceNsfwByStaff(report.targetId.toString(), change);
      } else if (report.targetType === "message") {
        const message = await db.query.messagesTable.findFirst({
          where: eq(messagesTable.id, BigInt(report.targetId)),
          columns: { channelId: true },
        });
        if (!message)
          throw new HttpException(
            HttpStatusCode.NotFound,
            "This message was deleted or is no longer available",
          );
        await setChannelNsfwByStaff(message.channelId.toString(), change);
      } else {
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Only posts, spaces and channels can be marked NSFW",
        );
      }

      res
        .status(HttpStatusCode.Success)
        .json({ report: await loadReport(reportId) });
    } catch (err) {
      next(err);
    }
  }

  static async removeMedia(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);
      const { reportId } = validateStaffReportParams.parse(req.params);
      const body = validateStaffReportRemoveMediaBody.parse(req.body);
      const report = await requireReport(reportId);

      if (report.targetType !== "message" && report.targetType !== "post")
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "Media can only be removed from messages and posts",
        );

      const target = {
        kind: report.targetType,
        id: BigInt(report.targetId),
      };
      const reason = formatStaffReportActionReason(report, body.reason);

      if ("attachmentId" in body)
        await removeAttachmentByStaff(
          target,
          body.attachmentId,
          actor.id,
          reason,
        );
      else
        await removeEmbedByStaff(
          target,
          body.embedIndex,
          body.embedUrl,
          actor.id,
          reason,
        );

      res
        .status(HttpStatusCode.Success)
        .json({ report: await loadReport(reportId) });
    } catch (err) {
      next(err);
    }
  }

  static async takedown(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = requireStaff(req.user);

      const { reportId } = validateStaffReportParams.parse(req.params);
      const { reason } = validateStaffReportTakedownBody.parse(req.body);

      const report = await db.query.reportsTable.findFirst({
        where: eq(reportsTable.id, BigInt(reportId)),
      });

      if (!report)
        throw new HttpException(HttpStatusCode.NotFound, "Report not found");

      if (report.targetType === "user")
        throw new HttpException(
          HttpStatusCode.BadRequest,
          "User accounts can't be taken down this way, use the disable action instead",
        );

      let contentAuthorId: bigint | null = null;
      let contentRemoved = false;
      const takedownReason = formatStaffReportActionReason(report, reason);

      if (report.targetType === "message") {
        const message = await db.query.messagesTable.findFirst({
          where: eq(messagesTable.id, BigInt(report.targetId)),
        });

        if (message) {
          contentAuthorId = message.authorId;
          contentRemoved = true;

          await db
            .delete(messagesTable)
            .where(eq(messagesTable.id, message.id));

          fireAndForgetAll([
            {
              label: "event:MessageDelete",
              run: () =>
                emitEvent({
                  event: "MessageDelete",
                  channel_id: message.channelId.toString(),
                  data: {
                    id: message.id,
                    channelId: message.channelId,
                  },
                }),
            },
            {
              label: "cache:delete:message",
              run: () => deleteCache("message", message.id.toString()),
            },
            {
              label: "cache:invalidate:messages",
              run: () =>
                invalidateCache("messages", message.channelId.toString()),
            },
          ]);
        }
      } else if (report.targetType === "post") {
        const post = await db.query.postsTable.findFirst({
          where: eq(postsTable.id, BigInt(report.targetId)),
        });

        if (post) {
          contentAuthorId = post.authorId;
          contentRemoved = true;

          await db.delete(postsTable).where(eq(postsTable.id, post.id));

          fireAndForgetAll([
            {
              label: "event:PostDelete",
              run: async () => {
                const notifyIds = [
                  post.authorId.toString(),
                  ...(await getFriendIds(post.authorId.toString())),
                ];

                await Promise.all(
                  notifyIds.map((id) =>
                    emitEvent({
                      event: "PostDelete",
                      user_id: id,
                      data: { id: post.id },
                    }),
                  ),
                );
              },
            },
            {
              label: "cache:delete:post",
              run: () => deleteCache("post", post.id.toString()),
            },
            {
              label: "cache:invalidate:posts",
              run: () => invalidateCache("posts", post.authorId.toString()),
            },
          ]);
        }
      } else if (report.targetType === "comment") {
        const comment = await db.query.postCommentsTable.findFirst({
          where: eq(postCommentsTable.id, BigInt(report.targetId)),
        });

        if (comment) {
          contentAuthorId = comment.authorId;
          contentRemoved = true;

          await db
            .delete(postCommentsTable)
            .where(eq(postCommentsTable.id, comment.id));

          const post = await db.query.postsTable.findFirst({
            where: eq(postsTable.id, comment.postId),
          });

          const notifyIds = Array.from(
            new Set(
              [comment.authorId.toString(), post?.authorId.toString()].filter(
                (id): id is string => !!id,
              ),
            ),
          );

          fireAndForgetAll([
            {
              label: "event:PostCommentDelete",
              run: () =>
                Promise.all(
                  notifyIds.map((id) =>
                    emitEvent({
                      event: "PostCommentDelete",
                      user_id: id,
                      data: {
                        id: comment.id,
                        postId: comment.postId,
                      },
                    }),
                  ),
                ),
            },
            {
              label: "cache:invalidate:postComments",
              run: () =>
                invalidateCache("postComments", comment.postId.toString()),
            },
          ]);
        }
      } else if (report.targetType === "space") {
        const space = await db.query.spacesTable.findFirst({
          where: eq(spacesTable.id, BigInt(report.targetId)),
          columns: {
            id: true,
            icon: true,
            banner: true,
            inviteBackground: true,
            guideBanner: true,
            ownerId: true,
          },
        });

        if (space) {
          contentAuthorId = space.ownerId;
          contentRemoved = true;

          await deleteSpaceAsStaff(space, actor.id, takedownReason);
        }
      } else if (report.targetType === "theme") {
        const [theme] = await db
          .update(themesTable)
          .set({ status: "removed" })
          .where(eq(themesTable.id, BigInt(report.targetId)))
          .returning({
            id: themesTable.id,
            authorId: themesTable.authorId,
          });

        if (theme) {
          contentAuthorId = theme.authorId;
          contentRemoved = true;

          const themeId = theme.id.toString();
          await deleteCache("theme", themeId);
          fireAndForgetAll([
            {
              label: "theme:takedown:notify",
              run: () => notifyThemeChanged(themeId, { includeOwnSpace: true }),
            },
          ]);
        }
      } else if (report.targetType === "font") {
        const [font] = await db
          .update(fontsTable)
          .set({ status: "removed", visibility: "private" })
          .where(eq(fontsTable.id, BigInt(report.targetId)))
          .returning({
            id: fontsTable.id,
            ownerId: fontsTable.ownerId,
            displayName: fontsTable.displayName,
          });

        if (font) {
          contentAuthorId = font.ownerId;
          contentRemoved = true;
          fireAndForgetAll([
            {
              label: "font:takedown:themes",
              run: () =>
                dropFontFromThemes({
                  fontId: font.id,
                  fontName: font.displayName,
                  ownerId: font.ownerId,
                  includeOwnerThemes: true,
                  notifyOwner: true,
                }),
            },
          ]);
        }
      } else if (report.targetType === "cosmetic") {
        const [cosmetic] = await db
          .update(cosmeticsTable)
          .set({ status: "removed", visibility: "private" })
          .where(eq(cosmeticsTable.id, BigInt(report.targetId)))
          .returning();

        if (cosmetic) {
          contentAuthorId = cosmetic.authorId;
          contentRemoved = true;
          fireAndForgetAll([
            {
              label: "cosmetic:takedown:notify",
              run: () => notifyCosmeticRemoved(cosmetic),
            },
          ]);
        }
      }

      await db
        .update(reportsTable)
        .set({
          status: "actioned",
          reviewedById: BigInt(actor.id),
          reviewedAt: new Date(),
        })
        .where(eq(reportsTable.id, BigInt(reportId)));

      if (contentAuthorId && report.targetType !== "space") {
        await db.insert(staffActionsTable).values({
          id: BigInt(Snowflake.generate()),
          actorId: BigInt(actor.id),
          targetId: contentAuthorId,
          action:
            `content.takedown.${report.targetType}` satisfies StaffActionType,
          reason: takedownReason,
        });
      }

      const updated = await loadReport(reportId);

      res.status(HttpStatusCode.Success).json({
        report: updated,
        contentRemoved,
      });
    } catch (err) {
      next(err);
    }
  }
}
