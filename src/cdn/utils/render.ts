import { HttpException, HttpStatusCode } from "@mutualzz/types";
import { getClientIp } from "@mutualzz/util";
import type { Request } from "express";
import { LRUCache } from "lru-cache";
import sharp, { type Sharp } from "sharp";

const RENDER_WINDOW_MS = 60_000;
const LARGE_RENDER_PIXELS = 1024 * 1024;

export const AVIF_OPTIONS = { quality: 50, effort: 2 };

export type RenderTarget =
  | { source: Uint8Array; size?: number | null }
  | { pixels: number };

interface LaneLimits {
  perIp: number;
  concurrent: number;
  waiting: number;
}

class RenderLane {
  private readonly rendersByIp = new LRUCache<string, { count: number }>({
    max: 10_000,
    ttl: RENDER_WINDOW_MS,
  });
  private readonly queue: (() => void)[] = [];
  private active = 0;

  constructor(private readonly limits: LaneLimits) {}

  async run<Result>(ip: string, render: () => Promise<Result>) {
    this.count(ip);
    await this.acquire();

    try {
      return await render();
    } finally {
      this.release();
    }
  }

  private count(ip: string) {
    if (process.env.NODE_ENV === "development") return;

    const entry = this.rendersByIp.get(ip);
    if (!entry) {
      this.rendersByIp.set(ip, { count: 1 });
      return;
    }

    entry.count++;
    if (entry.count > this.limits.perIp)
      throw new HttpException(HttpStatusCode.RateLimit, "Too many requests");
  }

  private async acquire() {
    if (this.active < this.limits.concurrent) {
      this.active++;
      return;
    }

    if (this.queue.length >= this.limits.waiting)
      throw new HttpException(
        HttpStatusCode.ServiceUnavailable,
        "Too many images are being processed",
      );

    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  private release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active--;
  }
}

const smallLane = new RenderLane({
  perIp: 3000,
  concurrent: 6,
  waiting: 1000,
});
const largeLane = new RenderLane({ perIp: 60, concurrent: 2, waiting: 50 });

const outputPixels = async (target: RenderTarget) => {
  if ("pixels" in target) return target.pixels;

  const {
    width = 0,
    height = 0,
    pageHeight,
  } = await sharp(target.source).metadata();
  const frameHeight = pageHeight ?? height;
  const longSide = Math.max(width, frameHeight, 1);
  const scale = target.size ? Math.min(1, target.size / longSide) : 1;

  return width * scale * frameHeight * scale;
};

export const limitRender = async <Result>(
  req: Request,
  target: RenderTarget,
  render: () => Promise<Result>,
): Promise<Result> => {
  const pixels = await outputPixels(target).catch(() => 0);
  const lane = pixels > LARGE_RENDER_PIXELS ? largeLane : smallLane;

  return lane.run(getClientIp(req) ?? "unknown", render);
};

export const resizeSquare = async (
  image: Sharp,
  source: Uint8Array,
  size: number,
) => {
  const { width, height, pageHeight } = await sharp(source).metadata();
  const largestSide = Math.max(width ?? size, pageHeight ?? height ?? size);
  const targetSize = Math.min(size, largestSide);

  return image.resize(targetSize, targetSize, { fit: "cover" });
};

export const resizeInside = async (
  image: Sharp,
  source: Uint8Array,
  size: number,
) => {
  const { width, height, pageHeight } = await sharp(source).metadata();
  const largestSide = Math.max(width ?? size, pageHeight ?? height ?? size);
  const targetSize = Math.min(size, largestSide);

  return image.resize(targetSize, targetSize, { fit: "inside" });
};
