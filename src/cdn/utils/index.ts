import crypto from "crypto";

export const ALLOWED_FORMATS = new Set([
    "png",
    "webp",
    "avif",
    "jpg",
    "jpeg",
    "gif",
]);

export function normalizeFormat(fmt?: string | null) {
    if (!fmt) return undefined;
    const f = fmt.toLowerCase();
    if (!ALLOWED_FORMATS.has(f)) return undefined;
    return f === "jpeg" ? "jpg" : f;
}

const CLAMPED_FRAME_DELAY_MS = 10;
const FASTEST_FRAME_DELAY_MS = 20;

export const playableFrameDelays = (delays?: number[]) =>
    delays?.map((delay) =>
        delay > 0 && delay <= CLAMPED_FRAME_DELAY_MS
            ? FASTEST_FRAME_DELAY_MS
            : delay,
    );

export const contentEtag = (buf: Uint8Array) =>
    'W/"' + crypto.createHash("sha1").update(buf).digest("hex") + '"';
