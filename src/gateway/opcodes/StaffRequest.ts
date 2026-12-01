import type { APIPrivateUser } from "@mutualzz/types";
import { HttpException } from "@mutualzz/types";
import { getUser, requireFounder, requireStaff } from "@mutualzz/util";
import { gatewayNoncePayload } from "@mutualzz/validators";
import { logger } from "../Logger";
import { Send } from "../util/Send";
import { SessionRuntime } from "../util/SessionRuntime";
import type { WebSocket } from "../util/WebSocket";

type StaffAckResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; message: string };

const ackStaff = (socket: WebSocket, nonce: string, result: StaffAckResult) =>
  Send(socket, {
    op: "Dispatch",
    t: "StaffAck",
    s: SessionRuntime.nextSequence(socket.sessionId, socket),
    d: { nonce, ...result },
  });

export async function ackInvalidStaffRequest(
  socket: WebSocket,
  data: unknown,
  message = "Invalid request",
) {
  const parsed = gatewayNoncePayload.safeParse(data);
  if (parsed.success)
    await ackStaff(socket, parsed.data.nonce, { ok: false, message });
}

export async function runAsStaff(
  socket: WebSocket,
  nonce: string,
  handler: (actor: APIPrivateUser) => Promise<Record<string, unknown>>,
  level: "staff" | "founder" = "staff",
) {
  if (!socket.userId) return;

  try {
    const user = await getUser(socket.userId, true);
    const actor =
      level === "founder" ? requireFounder(user) : requireStaff(user);
    const result = await handler(actor);
    await ackStaff(socket, nonce, { ok: true, ...result });
  } catch (error) {
    const isExpected = error instanceof HttpException;
    if (!isExpected) logger.error("Staff request failed", error);
    await ackStaff(socket, nonce, {
      ok: false,
      message: isExpected ? error.message : "Something went wrong",
    });
  }
}
