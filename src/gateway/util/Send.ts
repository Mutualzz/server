import {
    GatewayDispatchEvents,
    GatewayOpcodes,
    type GatewayPayload,
} from "@mutualzz/types";
import { logger } from "../Logger";
import { encodeJson } from "./Codec";
import { MAX_SOCKET_BACKLOG_BYTES } from "./Constants";
import { bufferDispatchFromPayload } from "./SessionEventBuffer";
import { SessionRuntime } from "./SessionRuntime";
import { touchSessionSeq } from "./Session";
import type { WebSocket } from "./WebSocket";

export function Send(socket: WebSocket, data: GatewayPayload) {
    const payload = {
        op: GatewayOpcodes[data.op],
        d: data.d,
        s: data.s,
        t: data.t ? GatewayDispatchEvents[data.t] : undefined,
    };

    if (
        socket.sessionId &&
        payload.op === GatewayOpcodes.Dispatch &&
        payload.s != null &&
        payload.t
    ) {
        if (data.t !== "Ready" && SessionRuntime.has(socket.sessionId))
            bufferDispatchFromPayload(socket.sessionId, {
                op: "Dispatch",
                t: data.t,
                d: data.d,
                s: data.s,
            });

        touchSessionSeq(socket.sessionId, payload.s);
        SessionRuntime.noteSequence(socket.sessionId, payload.s + 1);
    }

    return new Promise((resolve, reject) => {
        const live =
            SessionRuntime.getLiveSocket(socket.sessionId) ?? socket;

        if (live.readyState !== live.OPEN) {
            if (
                SessionRuntime.isDetached(socket.sessionId) ||
                live.readyState === live.CLOSING ||
                live.readyState === live.CLOSED
            ) {
                return resolve(null);
            }
            return reject(new Error("WebSocket is not open"));
        }

        if (live.bufferedAmount > MAX_SOCKET_BACKLOG_BYTES) {
            logger.warn(
                `Closing slow client ${live.userId} (session ${live.sessionId}) with ${live.bufferedAmount} unsent bytes`,
            );
            live.terminate();
            return resolve(null);
        }

        const sendsPlainJson =
            live.compress === "none" && live.codec?.name !== "etf";
        if (!live.codec || !live.compressor || sendsPlainJson) {
            live.send(encodeJson(payload), (err) => (err ? reject(err) : resolve(null)));
            return;
        }

        try {
            const encoded = live.codec.encode(payload);
            const compressed = live.compressor.compress(
                encoded instanceof Uint8Array
                    ? encoded
                    : new Uint8Array(encoded),
            );
            live.send(compressed, { binary: true }, (err) =>
                err ? reject(err) : resolve(null),
            );
        } catch (err) {
            reject(err);
        }
    });
}
