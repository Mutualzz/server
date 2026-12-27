import { initSync, JxlImage } from "jxl-oxide-wasm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { readTicksPerSecond } from "./header.ts";

export interface JxlWorkerInput {
  image: Uint8Array;
  maxPixels: number;
  maxMemoryBytes: number;
}

export type JxlWorkerReply =
  | {
      status: "decoded";
      animated: boolean;
      frames: Uint8Array<ArrayBuffer>[];
      delays: number[];
    }
  | { status: "too_large" | "unreadable"; detail: string }
  | { status: "failed"; detail: string };

const WASM_HEADER_BYTES = 8;
const WASM_PAGE_BYTES = 64 * 1024;
const MEMORY_SECTION_ID = 5;
const MAX_FRAME_DELAY_MS = 60_000;

const readVarint = (bytes: Buffer, start: number) => {
  let value = 0;
  let offset = start;
  let byte: number;
  do {
    byte = bytes[offset];
    value += (byte & 0x7f) * 2 ** (7 * (offset - start));
    offset++;
  } while (byte & 0x80);
  return { value, end: offset };
};

const writeVarint = (value: number) => {
  const bytes: number[] = [];
  let remaining = value;
  do {
    const byte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    bytes.push(remaining > 0 ? byte | 0x80 : byte);
  } while (remaining > 0);
  return bytes;
};

const limitWasmMemory = (moduleBytes: Buffer, maxMemoryBytes: number) => {
  let offset = WASM_HEADER_BYTES;
  while (offset < moduleBytes.length) {
    const sectionStart = offset;
    const sectionId = moduleBytes[offset];
    const sectionSize = readVarint(moduleBytes, offset + 1);
    const sectionEnd = sectionSize.end + sectionSize.value;

    if (sectionId === MEMORY_SECTION_ID) {
      const memoryCount = moduleBytes[sectionSize.end];
      const memoryFlags = moduleBytes[sectionSize.end + 1];
      if (memoryCount !== 1 || memoryFlags !== 0)
        throw new Error("Unexpected memory section in the JXL decoder");

      const minimumPages = readVarint(moduleBytes, sectionSize.end + 2).value;
      const content = [
        1,
        1,
        ...writeVarint(minimumPages),
        ...writeVarint(Math.floor(maxMemoryBytes / WASM_PAGE_BYTES)),
      ];
      return Buffer.concat([
        moduleBytes.subarray(0, sectionStart),
        Buffer.from([
          MEMORY_SECTION_ID,
          ...writeVarint(content.length),
          ...content,
        ]),
        moduleBytes.subarray(sectionEnd),
      ]);
    }
    offset = sectionEnd;
  }
  throw new Error("The JXL decoder has no memory section");
};

const loadDecoder = (maxMemoryBytes: number) => {
  const wasmPath = fileURLToPath(
    import.meta.resolve("jxl-oxide-wasm/module.wasm"),
  );
  initSync({ module: limitWasmMemory(readFileSync(wasmPath), maxMemoryBytes) });
};

const decode = (imageBytes: Uint8Array, maxPixels: number): JxlWorkerReply => {
  const image = new JxlImage();
  image.forceSrgb = true;
  image.feedBytes(imageBytes);

  const isReady = image.tryInit();
  const { width, height, numLoadedKeyframes: frameCount } = image;
  if (!isReady || !width || !height)
    return { status: "unreadable", detail: "JXL header is incomplete" };

  if (width * height * Math.max(frameCount, 1) > maxPixels)
    return {
      status: "too_large",
      detail: `${width}x${height} with ${frameCount} frames`,
    };

  if (!image.loaded || frameCount === 0)
    return { status: "unreadable", detail: "JXL file is truncated" };

  const ticksPerSecond = readTicksPerSecond(Buffer.from(imageBytes));
  const frames: Uint8Array<ArrayBuffer>[] = [];
  const delays: number[] = [];

  for (let i = 0; i < frameCount; i++) {
    const frame = image.render(i);
    const seconds = frame.duration / ticksPerSecond ** 2;
    delays.push(Math.min(Math.round(seconds * 1000), MAX_FRAME_DELAY_MS));
    frames.push(new Uint8Array(frame.encodeToPng()));
  }

  return { status: "decoded", animated: frameCount > 1, frames, delays };
};

const run = (input: JxlWorkerInput): JxlWorkerReply => {
  try {
    loadDecoder(input.maxMemoryBytes);
  } catch (error) {
    return { status: "failed", detail: String(error) };
  }

  try {
    return decode(input.image, input.maxPixels);
  } catch (error) {
    return { status: "unreadable", detail: String(error) };
  }
};

const reply = run(workerData as JxlWorkerInput);
parentPort?.postMessage(
  reply,
  reply.status === "decoded" ? reply.frames.map((frame) => frame.buffer) : [],
);
