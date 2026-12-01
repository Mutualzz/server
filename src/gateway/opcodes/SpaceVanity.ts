import { canSpaceUseVanity } from "@mutualzz/bitfield";
import {
  db,
  spacePartnerApplicationsTable,
  spacesTable,
} from "@mutualzz/database";
import type { APIPartnerApplication, GatewayPayload } from "@mutualzz/types";
import { HttpException, HttpStatusCode } from "@mutualzz/types";
import {
  execNormalized,
  requireSpacePermissions,
  Snowflake,
} from "@mutualzz/util";
import {
  gatewayNoncePayload,
  gatewayPartnerApplicationSubmitPayload,
  gatewaySpaceVanityGetPayload,
  PARTNER_REAPPLY_DAYS,
} from "@mutualzz/validators";
import dayjs from "dayjs";
import { desc, eq } from "drizzle-orm";
import { logger } from "../Logger";
import { Send } from "../util/Send";
import { SessionRuntime } from "../util/SessionRuntime";
import type { WebSocket } from "../util/WebSocket";

type AckResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; message: string };

const ack = (socket: WebSocket, nonce: string, result: AckResult) =>
  Send(socket, {
    op: "Dispatch",
    t: "SpaceVanityAck",
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
    d: { nonce, ...result },
  });

const ackInvalid = async (
  socket: WebSocket,
  data: unknown,
  message = "Invalid request",
) => {
  const parsed = gatewayNoncePayload.safeParse(data);
  if (parsed.success)
    await ack(socket, parsed.data.nonce, { ok: false, message });
};

const ackError = async (socket: WebSocket, nonce: string, error: unknown) => {
  const isExpected = error instanceof HttpException;
  if (!isExpected) logger.error("Space vanity request failed", error);
  await ack(socket, nonce, {
    ok: false,
    message: isExpected ? error.message : "Something went wrong",
  });
};

const loadLatestApplication = (spaceId: string) =>
  execNormalized<APIPartnerApplication>(
    db.query.spacePartnerApplicationsTable.findFirst({
      columns: {
        id: true,
        spaceId: true,
        userId: true,
        pitch: true,
        status: true,
        staffResponse: true,
        reviewedAt: true,
        createdAt: true,
      },
      where: eq(spacePartnerApplicationsTable.spaceId, BigInt(spaceId)),
      orderBy: desc(spacePartnerApplicationsTable.id),
    }),
  );

const reapplyDate = (application: APIPartnerApplication) =>
  dayjs(application.reviewedAt ?? application.createdAt).add(
    PARTNER_REAPPLY_DAYS,
    "days",
  );

export async function onSpaceVanityGet(this: WebSocket, { d }: GatewayPayload) {
  const { userId } = this;
  if (!userId) return;

  const parsed = gatewaySpaceVanityGetPayload.safeParse(d);
  if (!parsed.success) return ackInvalid(this, d);
  const { nonce, spaceId } = parsed.data;

  try {
    const { space } = await requireSpacePermissions({
      spaceId,
      userId,
      needed: ["ManageSpace"],
    });

    const row = await db.query.spacesTable.findFirst({
      columns: { vanityUses: true },
      where: eq(spacesTable.id, BigInt(spaceId)),
    });

    const isOwner = String(space.ownerId) === String(userId);
    const application = isOwner ? await loadLatestApplication(spaceId) : null;

    await ack(this, nonce, {
      ok: true,
      uses: row?.vanityUses ?? 0,
      application,
      canReapplyAt:
        application?.status === "rejected"
          ? reapplyDate(application).toISOString()
          : null,
    });
  } catch (error) {
    await ackError(this, nonce, error);
  }
}

export async function onPartnerApplicationSubmit(
  this: WebSocket,
  { d }: GatewayPayload,
) {
  const { userId } = this;
  if (!userId) return;

  const parsed = gatewayPartnerApplicationSubmitPayload.safeParse(d);
  if (!parsed.success)
    return ackInvalid(this, d, parsed.error.issues[0]?.message);
  const { nonce, spaceId, pitch } = parsed.data;

  try {
    const { space } = await requireSpacePermissions({
      spaceId,
      userId,
      needed: ["ManageSpace"],
    });

    if (String(space.ownerId) !== String(userId))
      throw new HttpException(
        HttpStatusCode.Forbidden,
        "Only the owner can apply",
      );

    if (canSpaceUseVanity(space.flags))
      throw new HttpException(
        HttpStatusCode.BadRequest,
        "This space is already official or partnered",
      );

    const latest = await loadLatestApplication(spaceId);
    if (latest?.status === "pending")
      throw new HttpException(
        HttpStatusCode.Conflict,
        "You already have an application under review",
      );
    if (latest?.status === "rejected" && dayjs().isBefore(reapplyDate(latest)))
      throw new HttpException(
        HttpStatusCode.RateLimit,
        "You can't apply again yet",
      );

    await db.insert(spacePartnerApplicationsTable).values({
      id: BigInt(Snowflake.generate()),
      spaceId: BigInt(spaceId),
      userId: BigInt(userId),
      pitch,
    });

    await ack(this, nonce, {
      ok: true,
      application: await loadLatestApplication(spaceId),
    });
  } catch (error) {
    await ackError(this, nonce, error);
  }
}
