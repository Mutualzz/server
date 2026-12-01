import type { GatewaySession } from "@mutualzz/types";
import { LRUCache } from "lru-cache";
import { SESSION_EXPIRY } from "../../util/Constants";
import { redis } from "../../util/Redis";

if (!process.env.SECRET)
    throw new Error("SECRET environment variable is not set");

export const sessionLRU = new LRUCache<string, GatewaySession>({
    max: 1000,
    ttl: SESSION_EXPIRY * 1000,
});

interface SaveSessionOpts {
    sessionId: string;
    userId: string | bigint | null;
    seq: number;
}

const SEQ_PERSIST_DELAY_MS = 1000;

const pendingSeqs = new Map<string, number>();
let seqTimer: NodeJS.Timeout | null = null;

function takePendingSeq(sessionId: string) {
    const seq = pendingSeqs.get(sessionId);
    pendingSeqs.delete(sessionId);
    return seq;
}

async function writePendingSeqs() {
    seqTimer = null;
    if (pendingSeqs.size === 0) return;

    const lastUsedAt = String(Date.now());
    const pipeline = redis.pipeline();
    for (const [sessionId, seq] of pendingSeqs) {
        const key = `gateway:sessions:${sessionId}`;
        pipeline.hmset(key, { seq: String(seq), lastUsedAt });
        pipeline.expire(key, SESSION_EXPIRY);
    }
    pendingSeqs.clear();

    await pipeline.exec();
}

export const flushAllSessionSeqs = async () => {
    if (seqTimer) clearTimeout(seqTimer);
    await writePendingSeqs();
};

async function writeSessionSeq(sessionId: string, seq: number) {
    const lastUsedAt = Date.now();
    const cached = sessionLRU.get(sessionId);
    const nextSeq = cached ? Math.max(cached.seq, seq) : seq;

    if (cached) {
        cached.seq = nextSeq;
        cached.lastUsedAt = lastUsedAt;
        sessionLRU.set(sessionId, cached);
    }

    await redis.hmset(`gateway:sessions:${sessionId}`, {
        seq: String(nextSeq),
        lastUsedAt: String(lastUsedAt),
    });
    await redis.expire(`gateway:sessions:${sessionId}`, SESSION_EXPIRY);
}

export const saveSession = async ({
    sessionId,
    userId,
    seq,
}: SaveSessionOpts) => {
    if (!userId) return;
    userId = userId.toString();

    seq = Math.max(seq, takePendingSeq(sessionId) ?? seq);

    const cached = sessionLRU.get(sessionId);
    if (cached) {
        seq = Math.max(seq, cached.seq);
    }

    const session: GatewaySession = {
        userId,
        seq,
        lastUsedAt: Date.now(),
    };

    await redis.hmset(`gateway:sessions:${sessionId}`, {
        userId,
        seq: seq.toString(),
        lastUsedAt: session.lastUsedAt.toString(),
    });

    await redis.expire(`gateway:sessions:${sessionId}`, SESSION_EXPIRY);
    await redis.sadd(`users:${userId}:gatewaySessions`, sessionId);

    sessionLRU.set(sessionId, session);
};

export const touchSessionSeq = (sessionId: string, seq: number) => {
    const session = sessionLRU.get(sessionId);
    if (session) {
        session.seq = Math.max(session.seq, seq);
        session.lastUsedAt = Date.now();
        sessionLRU.set(sessionId, session);
    }

    pendingSeqs.set(
        sessionId,
        Math.max(seq, pendingSeqs.get(sessionId) ?? 0),
    );
    if (seqTimer) return;

    seqTimer = setTimeout(() => {
        writePendingSeqs().catch(() => null);
    }, SEQ_PERSIST_DELAY_MS);
    seqTimer.unref();
};

export const flushSessionSeq = async (sessionId: string, seq?: number) => {
    const pending = takePendingSeq(sessionId);
    if (pending != null) seq = Math.max(seq ?? 0, pending);
    if (seq == null) return;
    await writeSessionSeq(sessionId, seq).catch(() => null);
};

export const getSession = async (
    sessionId: string,
): Promise<GatewaySession | null> => {
    let session = sessionLRU.get(sessionId);
    if (session) return session;

    const data = await redis.hgetall(`gateway:sessions:${sessionId}`);
    if (!data.seq) return null;

    session = {
        userId: data.userId,
        seq: Number(data.seq),
        lastUsedAt: Number(data.lastUsedAt),
    };

    sessionLRU.set(sessionId, session);

    return session;
};

export const revokeSession = async (sessionId: string) => {
    pendingSeqs.delete(sessionId);

    const session = await getSession(sessionId);
    if (!session) return false;

    const userId = session.userId.toString();

    await redis.del(`gateway:sessions:${sessionId}`);

    await redis.srem(`users:${userId}:gatewaySessions`, sessionId);

    sessionLRU.delete(sessionId);

    return true;
};
