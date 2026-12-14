import { GetObjectCommand } from "@aws-sdk/client-s3";
import { Logger } from "@mutualzz/logger";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Worker } from "node:worker_threads";
import { bucketName, s3Client } from "../S3.ts";

export interface NsfwScores {
  high: number;
  nsfw: number;
}

interface WorkerReply {
  ready?: boolean;
  requestId?: number;
  scores?: NsfwScores;
  error?: string;
}

interface PendingRequest {
  resolve: (scores: NsfwScores) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class DetectorUnavailableError extends Error {}

const logger = new Logger({ tag: "NsfwDetector" });

const MODEL_PATH = path.resolve(
  process.env.NSFW_MODEL_PATH ?? "models/nsfw-detector.onnx",
);
const MODEL_KEY = process.env.NSFW_MODEL_KEY;
const MODEL_SHA256 = process.env.NSFW_MODEL_SHA256?.toLowerCase();
const THREADS = Number(process.env.NSFW_DETECTOR_THREADS) || 2;
const REQUEST_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 120_000;

const WORKER_CANDIDATES = [
  new URL("./detectorWorker.mjs", import.meta.url),
  new URL("./util/nsfwScan/detectorWorker.mjs", import.meta.url),
];

const pending = new Map<number, PendingRequest>();
let nextRequestId = 1;
let workerPromise: Promise<Worker> | null = null;

const hashFile = async (filePath: string) => {
  const hash = createHash("sha256");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
};

const downloadModel = async () => {
  if (!MODEL_KEY)
    throw new Error(
      `NSFW model missing at ${MODEL_PATH} and NSFW_MODEL_KEY is not set`,
    );

  logger.info(`Downloading NSFW model from ${MODEL_KEY}`);
  await mkdir(path.dirname(MODEL_PATH), { recursive: true });
  const partialPath = `${MODEL_PATH}.partial`;

  try {
    const object = await s3Client.send(
      new GetObjectCommand({ Bucket: bucketName, Key: MODEL_KEY }),
    );
    if (!object.Body) throw new Error("NSFW model download had no body");
    await pipeline(object.Body as Readable, createWriteStream(partialPath));
    await rename(partialPath, MODEL_PATH);
  } catch (error) {
    await rm(partialPath, { force: true });
    throw error;
  }
};

const ensureModel = async () => {
  if (!existsSync(MODEL_PATH)) await downloadModel();
  if (!MODEL_SHA256) return;

  const actual = await hashFile(MODEL_PATH);
  if (actual === MODEL_SHA256) return;

  await rm(MODEL_PATH, { force: true });
  throw new Error(
    `NSFW model checksum mismatch (expected ${MODEL_SHA256}, got ${actual}); removed the file`,
  );
};

const failPending = (error: Error) => {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(error);
  }
  pending.clear();
};

const spawnWorker = async () => {
  await ensureModel();

  const workerFile = WORKER_CANDIDATES.find((candidate) =>
    existsSync(candidate),
  );
  if (!workerFile) throw new Error("NSFW detector worker file not found");

  const worker = new Worker(workerFile, {
    workerData: { modelPath: MODEL_PATH, threads: THREADS },
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("NSFW detector took too long to start"));
      void worker.terminate();
    }, START_TIMEOUT_MS);

    worker.once("message", (reply: WorkerReply) => {
      clearTimeout(timer);
      if (reply.ready) resolve();
      else reject(new Error(reply.error ?? "NSFW detector failed to start"));
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  worker.on("message", (reply: WorkerReply) => {
    if (reply.requestId === undefined) return;
    const request = pending.get(reply.requestId);
    if (!request) return;
    pending.delete(reply.requestId);
    clearTimeout(request.timer);
    if (reply.scores) request.resolve(reply.scores);
    else request.reject(new Error(reply.error ?? "NSFW detector failed"));
  });

  worker.on("error", (error) => {
    logger.error("NSFW detector worker crashed", error);
  });

  worker.on("exit", (exitCode) => {
    workerPromise = null;
    failPending(new Error(`NSFW detector worker exited (${exitCode})`));
  });

  logger.info("NSFW detector ready");
  return worker;
};

const getWorker = () => {
  workerPromise ??= spawnWorker().catch((error: unknown) => {
    workerPromise = null;
    throw new DetectorUnavailableError(
      error instanceof Error ? error.message : String(error),
    );
  });
  return workerPromise;
};

export const startNsfwDetector = async () => {
  await getWorker();
};

export const stopNsfwDetector = async () => {
  const current = workerPromise;
  workerPromise = null;
  failPending(new Error("NSFW detector stopped"));
  if (!current) return;
  const worker = await current.catch(() => null);
  await worker?.terminate();
};

export const scoreImage = async (image: Buffer): Promise<NsfwScores> => {
  const worker = await getWorker();
  const requestId = nextRequestId++;
  const copy = new Uint8Array(image);

  return new Promise<NsfwScores>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error("NSFW detector timed out"));
    }, REQUEST_TIMEOUT_MS);

    pending.set(requestId, { resolve, reject, timer });
    worker.postMessage({ requestId, image: copy }, [copy.buffer]);
  });
};
