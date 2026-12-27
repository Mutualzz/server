import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { JxlWorkerInput, JxlWorkerReply } from "./decoderWorker.ts";

export interface DecodedJxl {
  animated: boolean;
  frames: Buffer[];
  delays: number[];
}

interface JxlLimits {
  maxPixels?: number;
  maxMemoryBytes?: number;
  timeoutMs?: number;
}

export class JxlRejectedError extends Error {
  readonly reason: "too_large" | "unreadable" | "timeout" | "busy";

  constructor(reason: JxlRejectedError["reason"], detail: string) {
    super(`JXL ${reason}: ${detail}`);
    this.reason = reason;
  }
}

export const JXL_MAX_PIXELS = 30_000_000;
const MAX_WAITING_DECODES = 20;
const MAX_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

const WORKER_CANDIDATES = [
  new URL("./decoderWorker.mjs", import.meta.url),
  new URL("./util/jxl/decoderWorker.mjs", import.meta.url),
  new URL("./decoderWorker.ts", import.meta.url),
];

const runDecoder = (
  buffer: Buffer,
  {
    maxPixels = JXL_MAX_PIXELS,
    maxMemoryBytes = MAX_MEMORY_BYTES,
    timeoutMs = TIMEOUT_MS,
  }: JxlLimits,
) => {
  const workerFile = WORKER_CANDIDATES.find((candidate) =>
    existsSync(candidate),
  );
  if (!workerFile) throw new Error("JXL decoder worker file not found");

  const worker = new Worker(workerFile, {
    workerData: {
      image: new Uint8Array(buffer),
      maxPixels,
      maxMemoryBytes,
    } satisfies JxlWorkerInput,
  });

  return new Promise<DecodedJxl>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(new JxlRejectedError("timeout", `not done in ${timeoutMs} ms`)),
      timeoutMs,
    );

    worker.once("message", (reply: JxlWorkerReply) => {
      clearTimeout(timer);
      if (reply.status === "decoded")
        resolve({
          animated: reply.animated,
          frames: reply.frames.map((frame) => Buffer.from(frame.buffer)),
          delays: reply.delays,
        });
      else if (reply.status === "failed") reject(new Error(reply.detail));
      else reject(new JxlRejectedError(reply.status, reply.detail));
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once("exit", (exitCode) => {
      clearTimeout(timer);
      reject(new Error(`JXL decoder exited early (${exitCode})`));
    });
  }).finally(() => worker.terminate());
};

let lastDecode: Promise<unknown> = Promise.resolve();
let unfinishedDecodes = 0;

export const decodeJxl = async (
  buffer: Buffer,
  limits: JxlLimits = {},
): Promise<DecodedJxl> => {
  if (unfinishedDecodes > MAX_WAITING_DECODES)
    throw new JxlRejectedError("busy", `${unfinishedDecodes} decodes waiting`);

  unfinishedDecodes++;
  const decoding = lastDecode
    .then(() => runDecoder(buffer, limits))
    .finally(() => unfinishedDecodes--);
  lastDecode = decoding.catch(() => undefined);
  return decoding;
};
