import type { Server } from "http";

const DRAIN_MS = 4_000;
const IDLE_CHECK_MS = 100;

export const closeHttpServer = (server: Server, drainMs = DRAIN_MS) =>
  new Promise<void>((resolve) => {
    const idleCheck = setInterval(() => {
      server.closeIdleConnections();
    }, IDLE_CHECK_MS);
    const cutOff = setTimeout(() => {
      server.closeAllConnections();
    }, drainMs);

    server.close(() => {
      clearInterval(idleCheck);
      clearTimeout(cutOff);
      resolve();
    });
  });
