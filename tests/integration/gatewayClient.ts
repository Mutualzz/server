import { GatewayOpcodes } from "@mutualzz/types";
import { once } from "node:events";
import { WebSocket } from "ws";

const WAIT_TIMEOUT_MS = 10_000;

export interface GatewayMessage {
  op: number;
  d?: any;
  s?: number | null;
  t?: string | null;
}

interface Waiter {
  matches: (message: GatewayMessage) => boolean;
  resolve: (message: GatewayMessage) => void;
}

export const isEvent = (event: string) => (message: GatewayMessage) =>
  message.op === GatewayOpcodes.Dispatch && message.t === event;

export const connectGateway = async (url: string) => {
  const socket = new WebSocket(url, {
    headers: { "user-agent": "mutualzz-integration-test" },
  });
  const unread: GatewayMessage[] = [];
  const waiters = new Set<Waiter>();
  let lastSequence = 0;

  const closed = once(socket, "close").then(([code, reason]) => ({
    code: code as number,
    reason: String(reason),
  }));

  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as GatewayMessage;
    if (typeof message.s === "number")
      lastSequence = Math.max(lastSequence, message.s);

    for (const waiter of waiters) {
      if (!waiter.matches(message)) continue;
      waiters.delete(waiter);
      waiter.resolve(message);
      return;
    }
    unread.push(message);
  });

  await once(socket, "open");

  const waitFor = (
    matches: (message: GatewayMessage) => boolean,
    timeoutMs = WAIT_TIMEOUT_MS,
  ) => {
    const index = unread.findIndex(matches);
    if (index !== -1) return Promise.resolve(unread.splice(index, 1)[0]);

    return new Promise<GatewayMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error("Timed out waiting for a gateway message"));
      }, timeoutMs);
      const waiter: Waiter = {
        matches,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      };
      waiters.add(waiter);
    });
  };

  const send = (op: number, data?: unknown) =>
    socket.send(JSON.stringify({ op, d: data }));

  const hello = await waitFor((message) => message.op === GatewayOpcodes.Hello);

  return {
    hello,
    closed,
    send,
    waitFor,
    unread,
    lastSequence: () => lastSequence,
    close: async () => {
      if (socket.readyState === socket.CLOSED) return;
      socket.close(1000);
      await closed;
    },
  };
};

export type GatewayConnection = Awaited<ReturnType<typeof connectGateway>>;

export const identify = async (url: string, token: string) => {
  const connection = await connectGateway(url);
  connection.send(GatewayOpcodes.Identify, { token });
  const ready = await connection.waitFor(isEvent("READY"));
  return { connection, ready };
};
