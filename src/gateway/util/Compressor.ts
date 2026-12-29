import { deflateSync, unzipSync } from "node:zlib";
import type { Compression } from "./Negotation";

const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const COMPRESSED_FIRST_BYTES = new Set([0x78, 0x1f]);

export interface Compressor {
    name: Compression;
    compress(bytes: Uint8Array): Uint8Array;
    decompress(bytes: Uint8Array): Uint8Array;
}

function toUint8Array(bytes: Uint8Array): Uint8Array {
    const out = new Uint8Array(bytes.byteLength);
    out.set(bytes);
    return out;
}

export async function createCompressor(name: Compression): Promise<Compressor> {
    if (name === "zlib-stream") {
        return {
            name: "zlib-stream",
            compress: (bytes) => deflateSync(bytes, { level: 6 }),
            decompress: (bytes) =>
                toUint8Array(
                    COMPRESSED_FIRST_BYTES.has(bytes[0])
                        ? unzipSync(bytes, {
                              maxOutputLength: MAX_DECOMPRESSED_BYTES,
                          })
                        : bytes,
                ),
        };
    }

    return {
        name: "none",
        compress: (b) => toUint8Array(b),
        decompress: (b) => toUint8Array(b),
    };
}
