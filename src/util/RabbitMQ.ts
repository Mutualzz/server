/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import { Logger } from "@mutualzz/logger";
import {
  type BaseEvent,
  type EVENT,
  isThreadChannelType,
} from "@mutualzz/types";
import amqplib, {
  type Channel,
  type ChannelModel,
  type ConsumeMessage,
} from "amqplib";
import { JSONReplacer } from "./JSON";
import { markShared } from "./SharedPayload";

const logger = new Logger({
  tag: "RabbitMQ",
});

const URI = `amqp://${process.env.RABBIT_USERNAME}:${process.env.RABBIT_PASSWORD}@${process.env.RABBIT_HOSTNAME}:${process.env.RABBIT_PORT}/%2f`;
const RECONNECT_DELAY_MS = 3000;
const EVENT_EXCHANGE = "mutualzz.events";
const HANDLERS_PER_TURN = 50;

type EventHandler = (event: EventOpts) => unknown;

interface Subscription {
  handler: EventHandler;
  active: boolean;
}

interface Delivery {
  id: string;
  event: EVENT;
  content: Buffer;
}

export class RabbitMQ {
  static connection: ChannelModel | null = null;
  static channel: Channel | null = null;

  private static connecting: Promise<void> | null = null;
  private static reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private static shuttingDown = false;
  private static enabled = false;

  static attachChannelHandlers(channel: Channel, label: string) {
    channel.on("error", (error) => {
      logger.error(`RabbitMQ channel error (${label})`, error);
    });

    channel.on("close", () => {
      logger.warn(`RabbitMQ channel closed (${label})`);
      if (label === "publish" && this.channel === channel) {
        this.channel = null;
        if (this.connection && !this.shuttingDown) {
          void this.ensureChannel().catch((error) => {
            logger.error(`Failed to recreate publish channel: ${error}`);
          });
        }
      }
    });
  }

  static async init() {
    this.shuttingDown = false;
    await this.connect();
  }

  static async close() {
    this.shuttingDown = true;
    this.enabled = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const channel = this.channel;
    const connection = this.connection;
    this.channel = null;
    this.connection = null;

    try {
      await channel?.close();
    } catch {
      // ignore
    }

    try {
      await connection?.close();
    } catch {
      // ignore
    }
  }

  static async ensureChannel(): Promise<Channel> {
    if (this.channel) return this.channel;
    await this.connect();
    if (!this.channel) {
      throw new Error("RabbitMQ channel unavailable");
    }
    return this.channel;
  }

  static isEnabled() {
    return this.enabled && !this.shuttingDown;
  }

  private static scheduleReconnect() {
    if (this.shuttingDown || this.reconnectTimer || this.connecting) return;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch((error) => {
        logger.error(`RabbitMQ reconnect failed: ${error}`);
        this.scheduleReconnect();
      });
    }, RECONNECT_DELAY_MS);
  }

  private static async connect() {
    if (this.shuttingDown) return;
    if (this.channel) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      try {
        if (!this.connection) {
          this.connection = await amqplib.connect(URI, {
            timeout: 10000,
          });
          logger.info("Connected to RabbitMQ");

          this.connection.on("error", (error) => {
            logger.error("RabbitMQ connection error", error);
          });

          this.connection.on("close", () => {
            logger.warn("RabbitMQ connection closed");
            this.connection = null;
            this.channel = null;
            this.scheduleReconnect();
          });
        }

        const channel = await this.connection.createChannel();
        this.attachChannelHandlers(channel, "publish");
        await channel.assertExchange(EVENT_EXCHANGE, "fanout", {
          durable: false,
        });
        this.channel = channel;
        this.enabled = true;
        logger.info("Channel created");
        if (subscriptions.size > 0)
          ensureEventStream().catch((error: unknown) => {
            logger.error(`Failed to open event stream: ${error}`);
          });
      } catch (error) {
        this.connection = null;
        this.channel = null;
        logger.error(`Failed to connect to RabbitMQ: ${error}`);
        throw error;
      } finally {
        this.connecting = null;
        if (!this.channel) this.scheduleReconnect();
      }
    })();

    return this.connecting;
  }
}

export type EventOpts = Pick<BaseEvent, "event" | "data">;

const subscriptions = new Map<string, Set<Subscription>>();
const lostCallbacks = new Set<() => void>();
const deliveries: Delivery[] = [];

let stream: Promise<void> | null = null;
let streamGeneration = 0;
let draining = false;

export const onEventStreamLost = (callback: () => void) => {
  lostCallbacks.add(callback);
};

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function runHandler(
  subscription: Subscription,
  id: string,
  event: EVENT,
  data: unknown,
) {
  const onFailure = (error: unknown) => {
    logger.error(`Failed to handle ${event} on ${id}: ${error}`);
  };

  try {
    Promise.resolve(subscription.handler({ event, data })).catch(onFailure);
  } catch (error) {
    onFailure(error);
  }
}

async function deliver({ id, event, content }: Delivery) {
  const targets = subscriptions.get(id);
  if (!targets?.size) return;

  let data: unknown;
  try {
    data = JSON.parse(content.toString());
  } catch (error) {
    logger.error(`Dropped unreadable ${event} on ${id}: ${error}`);
    return;
  }
  markShared(data);

  let handled = 0;
  for (const subscription of [...targets]) {
    if (!subscription.active) continue;
    runHandler(subscription, id, event, data);
    handled++;
    if (handled % HANDLERS_PER_TURN === 0) await nextTurn();
  }
}

async function drainDeliveries() {
  if (draining) return;
  draining = true;

  try {
    let delivery = deliveries.shift();
    while (delivery) {
      await deliver(delivery);
      delivery = deliveries.shift();
    }
  } finally {
    draining = false;
  }
}

function enqueueDelivery(delivery: Delivery) {
  if (!subscriptions.get(delivery.id)?.size) return;
  deliveries.push(delivery);
  void drainDeliveries();
}

function onStreamMessage(message: ConsumeMessage) {
  enqueueDelivery({
    id: message.fields.routingKey,
    event: message.properties.type as EVENT,
    content: message.content,
  });
}

function loseStream(generation: number) {
  if (generation !== streamGeneration) return;
  streamGeneration++;
  stream = null;
  if (!RabbitMQ.isEnabled()) return;

  logger.warn("Event stream lost");
  deliveries.length = 0;

  for (const callback of lostCallbacks) {
    try {
      callback();
    } catch (error) {
      logger.error(`Event stream lost callback failed: ${error}`);
    }
  }
}

async function openStream(generation: number) {
  await RabbitMQ.ensureChannel();
  const connection = RabbitMQ.connection;
  if (!connection) throw new Error("RabbitMQ connection unavailable");

  const channel = await connection.createChannel();
  RabbitMQ.attachChannelHandlers(channel, "events");
  channel.on("close", () => {
    loseStream(generation);
  });

  const { queue } = await channel.assertQueue("", {
    exclusive: true,
    autoDelete: true,
  });
  await channel.bindQueue(queue, EVENT_EXCHANGE, "");
  await channel.consume(
    queue,
    (message) => {
      if (message) onStreamMessage(message);
      else channel.close().catch(() => null);
    },
    { noAck: true },
  );
}

export const ensureEventStream = async () => {
  if (!RabbitMQ.isEnabled()) return;

  if (!stream) {
    const opening = openStream(streamGeneration);
    stream = opening;
    opening.catch(() => {
      if (stream === opening) stream = null;
    });
  }

  await stream;
};

export const subscribeEvent = (id: string, handler: EventHandler) => {
  const subscription: Subscription = { handler, active: true };
  const existing = subscriptions.get(id) ?? new Set<Subscription>();
  existing.add(subscription);
  subscriptions.set(id, existing);

  return () => {
    subscription.active = false;
    existing.delete(subscription);
    if (existing.size === 0 && subscriptions.get(id) === existing)
      subscriptions.delete(id);
  };
};

export const publishToStream = async (
  id: string,
  event: string,
  data: unknown,
) => {
  try {
    const content = Buffer.from(JSON.stringify(data ?? null, JSONReplacer));

    if (!RabbitMQ.isEnabled()) {
      enqueueDelivery({ id, event: event as EVENT, content });
      return;
    }

    const channel = await RabbitMQ.ensureChannel();
    const success = channel.publish(EVENT_EXCHANGE, id, content, {
      type: event,
    });

    if (!success) {
      logger.debug(`Publish buffer full after ${event} to ${id}`);
    } else {
      logger.debug(`Published event ${event} to ${id}`);
    }
  } catch (error) {
    logger.error(`Failed to emit event ${event} to ${id}: ${error}`);
  }
};

const CHANNEL_ROUTE_CACHE_LIMIT = 50_000;
const channelRoutes = new Map<string, string>();

const resolveChannelRoute = async (channelId: string) => {
  const cached = channelRoutes.get(channelId);
  if (cached) return cached;

  const { getChannel } = await import("./Helpers");
  const channel = await getChannel(channelId).catch(() => null);
  if (!channel) return channelId;

  const route =
    isThreadChannelType(channel.type) && channel.parentId
      ? String(channel.parentId)
      : channelId;
  if (channelRoutes.size >= CHANNEL_ROUTE_CACHE_LIMIT) channelRoutes.clear();
  channelRoutes.set(channelId, route);
  return route;
};

export const emitEvent = async (payload: BaseEvent) => {
  const id = payload.space_id
    ? payload.space_id.toString()
    : payload.channel_id
      ? await resolveChannelRoute(payload.channel_id.toString())
      : payload.user_id?.toString();
  if (!id) {
    logger.error("No id provided for event emission");
    return;
  }

  await publishToStream(id, payload.event, payload.data);
};
