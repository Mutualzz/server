import type { WireGatewayPayload } from "@mutualzz/types";
import { isShared, jsonBody, JSONReplacer } from "@mutualzz/util";
import { logger } from "../Logger";
import type { Encoding } from "./Negotation";

const ETF_VERSION = 131;
const ETF_MAP = 116;
const ETF_BINARY = 109;
const ETF_SMALL_INTEGER = 97;
const ETF_INTEGER = 98;
const MAX_INT32 = 2 ** 31 - 1;

type SharedEncode = (data: WireGatewayPayload) => Uint8Array;

export interface Codec {
    name: Encoding;
    encode(data: WireGatewayPayload): ArrayBuffer | Uint8Array;
    decode(bytes: Uint8Array): any;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
}

function etfBinary(text: string) {
    const bytes = Buffer.from(text);
    const header = Buffer.alloc(5);
    header[0] = ETF_BINARY;
    header.writeUInt32BE(bytes.length, 1);
    return Buffer.concat([header, bytes]);
}

function etfInteger(value: number) {
    if (value <= 255) return Buffer.from([ETF_SMALL_INTEGER, value]);
    const encoded = Buffer.alloc(5);
    encoded[0] = ETF_INTEGER;
    encoded.writeInt32BE(value, 1);
    return encoded;
}

const etfKeys = {
    op: etfBinary("op"),
    d: etfBinary("d"),
    s: etfBinary("s"),
    t: etfBinary("t"),
};
const etfMapHeader = Buffer.from([ETF_VERSION, ETF_MAP, 0, 0, 0, 4]);
const etfEventNames = new Map<string, Buffer>();
const etfBodies = new WeakMap<object, Buffer>();

function etfEventName(name: string) {
    const cached = etfEventNames.get(name);
    if (cached) return cached;

    const encoded = etfBinary(name);
    etfEventNames.set(name, encoded);
    return encoded;
}

const canSplice = (data: WireGatewayPayload) =>
    isShared(data.d) &&
    data.t != null &&
    data.s != null &&
    data.s >= 0 &&
    data.s <= MAX_INT32;

function createEtfSplicer(
    pack: (data: unknown) => ArrayBuffer,
): SharedEncode {
    return (data) => {
        const shared = data.d as object;
        let body = etfBodies.get(shared);
        if (!body) {
            body = Buffer.from(pack(shared)).subarray(1);
            etfBodies.set(shared, body);
        }

        return Buffer.concat([
            etfMapHeader,
            etfKeys.op,
            etfInteger(data.op),
            etfKeys.d,
            body,
            etfKeys.s,
            etfInteger(data.s ?? 0),
            etfKeys.t,
            etfEventName(data.t ?? ""),
        ]);
    };
}

export const encodeJson = (data: WireGatewayPayload) =>
    canSplice(data)
        ? `{"op":${data.op},"d":${jsonBody(data.d)},"s":${data.s},"t":${JSON.stringify(data.t)}}`
        : JSON.stringify(data, JSONReplacer);

export async function createCodec(encoding: Encoding): Promise<Codec> {
    if (encoding === "etf") {
        try {
            const erl = await import("harmony-erlpack");

            const splice = createEtfSplicer(erl.pack);

            return {
                name: "etf",
                encode: (data) =>
                    canSplice(data) ? splice(data) : erl.pack(data),
                decode: (bytes) => erl.unpack(toArrayBuffer(bytes)),
            };
        } catch (err: any) {
            logger.error(
                `Failed to load erlpack, falling back to JSON codec ${err.stack}`,
            );
        }
    }

    return {
        name: "json",
        encode: (data) => Buffer.from(encodeJson(data)),
        decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)),
    };
}
