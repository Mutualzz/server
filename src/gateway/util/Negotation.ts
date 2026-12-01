export type Encoding = "json" | "etf";
export type Compression = "none" | "zlib-stream";

const ALLOWED_ENCODINGS = new Set<Encoding>(["json", "etf"]);
const ALLOWED_COMPRESSIONS = new Set<Compression>(["none", "zlib-stream"]);

export function parseNegotiationParams(url: string): {
    encoding: Encoding;
    compress: Compression;
} {
    const queryStart = url.indexOf("?");
    const searchParams = new URLSearchParams(
        queryStart === -1 ? "" : url.slice(queryStart + 1),
    );
    const encoding = (searchParams.get("encoding") ?? "json") as Encoding;
    const compress = (searchParams.get("compress") ??
        "zlib-stream") as Compression;

    return {
        encoding: ALLOWED_ENCODINGS.has(encoding) ? encoding : "json",
        // default to zlib-stream if not chosen
        compress: ALLOWED_COMPRESSIONS.has(compress) ? compress : "none",
    };
}
