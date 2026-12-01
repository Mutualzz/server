import { Logger } from "@mutualzz/logger";
import { publishToStream, subscribeEvent } from "@mutualzz/util";
import { isSplitProcess, PROCESS_ID } from "@mutualzz/util/Services.ts";
import { persistBridgeEvent } from "./BridgeMessages";
import { isPersistedBridgeEvent, type BridgeEvent } from "./types";

const logger = new Logger({ tag: "BridgeBus" });

const streamIdFor = (bridgeId: string) => `bridge:${bridgeId}`;

type BridgeListener = (event: BridgeEvent) => void;

interface BridgeEnvelope {
  origin: string;
  event: BridgeEvent;
}

interface BridgeListeners {
  listeners: Set<BridgeListener>;
  cancelStream: () => void;
}

const bridges = new Map<string, BridgeListeners>();

const deliverLocally = (event: BridgeEvent) => {
  for (const listener of bridges.get(event.bridgeId)?.listeners ?? []) {
    try {
      listener(event);
    } catch (error) {
      logger.error(`Local bridge listener error: ${error}`);
    }
  }
};

export const publishBridgeEvent = async (
  event: BridgeEvent,
  opts?: { skipPersist?: boolean },
) => {
  if (!opts?.skipPersist && isPersistedBridgeEvent(event)) {
    await persistBridgeEvent(event);
  }

  deliverLocally(event);

  if (!isSplitProcess()) return;

  const envelope: BridgeEnvelope = { origin: PROCESS_ID, event };
  await publishToStream(streamIdFor(event.bridgeId), event.type, envelope);
};

/** Subscribe to events published by any process. */
export const subscribeBridge = (bridgeId: string, listener: BridgeListener) => {
  const bridge = bridges.get(bridgeId) ?? {
    listeners: new Set<BridgeListener>(),
    cancelStream: subscribeEvent(streamIdFor(bridgeId), ({ data }) => {
      const { origin, event } = data as BridgeEnvelope;
      if (origin !== PROCESS_ID) deliverLocally(event);
    }),
  };
  bridge.listeners.add(listener);
  bridges.set(bridgeId, bridge);

  return () => {
    bridge.listeners.delete(listener);
    if (bridge.listeners.size > 0 || bridges.get(bridgeId) !== bridge) return;
    bridge.cancelStream();
    bridges.delete(bridgeId);
  };
};
