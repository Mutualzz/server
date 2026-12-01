import type { GatewayPayload } from "@mutualzz/types";
import { redis } from "../../util/Redis";
import { jsonBody } from "../../util/SharedPayload";
import { logger } from "../Logger";
import { HEARTBEAT_INTERVAL, RESUME_WINDOW_MS } from "./Constants";
import { clearHiddenChannels } from "./HiddenChannelStore";

export interface BufferedDispatch {
    s: number;
    t: NonNullable<GatewayPayload["t"]>;
    d: unknown;
    bufferedAt?: number;
}

const MAX_EVENTS_PER_SESSION = 500;
const MAX_EVENT_AGE_MS = RESUME_WINDOW_MS + HEARTBEAT_INTERVAL * 2;
const BUFFER_TTL_SEC = Math.ceil(RESUME_WINDOW_MS / 1000);

const WRITE_DELAY_MS = 25;
const MAX_QUEUED_WRITES = 500;

const localBuffers = new Map<string, BufferedDispatch[]>();

let queuedWrites = new Map<string, (string | number)[]>();
let queuedWriteCount = 0;
let writeTimer: NodeJS.Timeout | null = null;
let writeChain: Promise<void> = Promise.resolve();

function bufferKey(sessionId: string) {
    return `gateway:resume:events:${sessionId}`;
}

function pruneLocal(events: BufferedDispatch[]) {
    const oldestAllowed = Date.now() - MAX_EVENT_AGE_MS;
    const firstFresh = events.findIndex(
        (event) => (event.bufferedAt ?? 0) >= oldestAllowed,
    );
    const expired = firstFresh === -1 ? events.length : firstFresh;
    const overflow = Math.max(0, events.length - MAX_EVENTS_PER_SESSION);
    events.splice(0, Math.max(expired, overflow));
    return events;
}

function parseEvent(raw: string): BufferedDispatch | null {
    try {
        const parsed = JSON.parse(raw) as BufferedDispatch;
        if (
            typeof parsed?.s !== "number" ||
            typeof parsed?.t !== "string" ||
            !("d" in parsed)
        ) {
            return null;
        }
        return { ...parsed, bufferedAt: Date.now() };
    } catch {
        return null;
    }
}

function mergeEvents(
    ...lists: BufferedDispatch[][]
): BufferedDispatch[] {
    const bySeq = new Map<number, BufferedDispatch>();
    for (const list of lists) {
        for (const event of list) {
            bySeq.set(event.s, event);
        }
    }
    return pruneLocal(
        [...bySeq.values()].sort((a, b) => a.s - b.s),
    );
}

function appendLocal(sessionId: string, event: BufferedDispatch) {
    const existing = localBuffers.get(sessionId) ?? [];
    localBuffers.set(sessionId, existing);

    const newestSeq = existing.at(-1)?.s;
    if (
        newestSeq != null &&
        event.s <= newestSeq &&
        existing.some((entry) => entry.s === event.s)
    )
        return false;

    existing.push({ ...event, bufferedAt: Date.now() });
    pruneLocal(existing);
    return true;
}

async function writeBatch(writes: Map<string, (string | number)[]>) {
    const pipeline = redis.pipeline();
    for (const [sessionId, entries] of writes) {
        const key = bufferKey(sessionId);
        pipeline.zadd(key, ...entries);
        pipeline.zremrangebyrank(key, 0, -(MAX_EVENTS_PER_SESSION + 1));
        pipeline.expire(key, BUFFER_TTL_SEC);
    }
    await pipeline.exec();
}

function flushWrites() {
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = null;
    if (queuedWrites.size === 0) return writeChain;

    const writes = queuedWrites;
    queuedWrites = new Map();
    queuedWriteCount = 0;

    writeChain = writeChain
        .then(() => writeBatch(writes))
        .catch((error: unknown) => {
            logger.error("Failed to save resume events", error);
        });
    return writeChain;
}

function queueWrite(sessionId: string, event: BufferedDispatch) {
    const entries = queuedWrites.get(sessionId) ?? [];
    entries.push(
        event.s,
        `{"s":${event.s},"t":${JSON.stringify(event.t)},"d":${jsonBody(event.d)}}`,
    );
    queuedWrites.set(sessionId, entries);
    queuedWriteCount++;

    if (queuedWriteCount >= MAX_QUEUED_WRITES) void flushWrites();
    else
        writeTimer ??= setTimeout(() => {
            void flushWrites();
        }, WRITE_DELAY_MS);
}

async function loadFromRedis(sessionId: string): Promise<BufferedDispatch[]> {
    const rows = await redis.zrange(bufferKey(sessionId), 0, -1);
    const events: BufferedDispatch[] = [];
    for (const row of rows) {
        const parsed = parseEvent(row);
        if (parsed) events.push(parsed);
    }
    return events.sort((a, b) => a.s - b.s);
}

export async function flushSessionBufferWrites(sessionId: string) {
    if (!sessionId) return;
    if (queuedWrites.has(sessionId)) flushWrites();
    await writeChain;
}

export async function flushAllSessionBufferWrites() {
    await flushWrites();
}

async function getBuffer(sessionId: string): Promise<BufferedDispatch[]> {
    if (!sessionId) return [];

    await flushSessionBufferWrites(sessionId);

    const local = localBuffers.get(sessionId) ?? [];
    let remote: BufferedDispatch[];
    try {
        remote = await loadFromRedis(sessionId);
    } catch {
        remote = [];
    }

    const merged = mergeEvents(remote, local);
    localBuffers.set(sessionId, merged);
    return merged;
}

export function appendSessionDispatch(
    sessionId: string,
    event: BufferedDispatch,
) {
    if (!sessionId) return;
    if (appendLocal(sessionId, event)) queueWrite(sessionId, event);
}

export async function getDispatchesSince(
    sessionId: string,
    afterSeq: number,
): Promise<BufferedDispatch[]> {
    const events = await getBuffer(sessionId);
    return events.filter((event) => event.s > afterSeq);
}

export async function getBufferedMaxSeq(
    sessionId: string,
): Promise<number | null> {
    const events = await getBuffer(sessionId);
    if (events.length === 0) return null;
    return events[events.length - 1]?.s ?? null;
}

export async function clearSessionBuffer(sessionId: string) {
    if (!sessionId) return;
    await flushSessionBufferWrites(sessionId);
    localBuffers.delete(sessionId);
    try {
        await redis.del(bufferKey(sessionId));
        await clearHiddenChannels(sessionId);
    } catch {
        // ignore
    }
}

export async function touchSessionBuffer(sessionId: string) {
    if (!sessionId) return;
    await flushSessionBufferWrites(sessionId);
    try {
        await redis.expire(bufferKey(sessionId), BUFFER_TTL_SEC);
    } catch {
        // ignore
    }
}

export async function canResumeFromSeq(
    sessionId: string,
    clientSeq: number,
    serverLastEventSeq: number,
): Promise<boolean> {
    const events = await getBuffer(sessionId);
    const bufferedMax = events.length
        ? (events[events.length - 1]?.s ?? null)
        : null;
    const lastServerEvent = Math.max(
        serverLastEventSeq,
        bufferedMax ?? serverLastEventSeq,
    );

    if (clientSeq > lastServerEvent) return false;

    if (events.length === 0) {
        return clientSeq === lastServerEvent;
    }

    const oldest = events[0]?.s ?? 0;
    return clientSeq >= oldest - 1;
}

export function bufferDispatchFromPayload(
    sessionId: string,
    data: GatewayPayload,
) {
    if (data.op !== "Dispatch" || data.s == null || !data.t) return;

    appendSessionDispatch(sessionId, {
        s: data.s,
        t: data.t,
        d: data.d,
    });
}
