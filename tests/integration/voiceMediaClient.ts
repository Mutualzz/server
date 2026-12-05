import wrtc from "@roamhq/wrtc";
import { VoiceOpcodes } from "@mutualzz/types";
import * as mediasoupClient from "mediasoup-client";
import { once } from "node:events";
import { WebSocket } from "ws";

const SAMPLE_RATE = 48_000;
const FRAME_SAMPLES = SAMPLE_RATE / 100;
const VIDEO_WIDTH = 320;
const VIDEO_HEIGHT = 240;
const REPLY_TIMEOUT_MS = 10_000;
const LOUD_SAMPLE = 1_000;

Object.assign(globalThis, {
  RTCPeerConnection: wrtc.RTCPeerConnection,
  MediaStream: wrtc.MediaStream,
  MediaStreamTrack: wrtc.MediaStreamTrack,
});

interface AudioFrame {
  samples: Int16Array;
  sampleRate: number;
  bitsPerSample: number;
  channelCount: number;
  numberOfFrames: number;
}

interface VideoFrame {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

interface Nonstandard {
  RTCAudioSource: new () => {
    createTrack: () => MediaStreamTrack;
    onData: (frame: AudioFrame) => void;
  };
  RTCAudioSink: new (track: MediaStreamTrack) => {
    ondata: ((frame: AudioFrame) => void) | null;
    stop: () => void;
  };
  RTCVideoSource: new () => {
    createTrack: () => MediaStreamTrack;
    onFrame: (frame: VideoFrame) => void;
  };
  RTCVideoSink: new (track: MediaStreamTrack) => {
    onframe: ((event: { frame: VideoFrame }) => void) | null;
    stop: () => void;
  };
}

const nonstandard = (wrtc as unknown as { nonstandard: Nonstandard })
  .nonstandard;

interface VoiceReply {
  id?: string;
  op?: string;
  ok?: boolean;
  data?: any;
  error?: { code: string; message: string };
}

export interface ReceivedStream {
  producerId: string;
  loudAudioFrames: () => number;
  videoFrames: () => number;
}

export const connectVoiceMedia = async (voiceUrl: string, token: string) => {
  const socket = new WebSocket(voiceUrl);
  const pendingReplies = new Map<string, (reply: VoiceReply) => void>();
  const events: VoiceReply[] = [];
  const eventWaiters = new Set<{
    matches: (event: VoiceReply) => boolean;
    resolve: (event: VoiceReply) => void;
  }>();
  const timers = new Set<NodeJS.Timeout>();
  const stopSinks: (() => void)[] = [];
  let nextId = 0;

  const closed = once(socket, "close").then(([code]) => code as number);

  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw)) as VoiceReply;
    if (message.id && pendingReplies.has(message.id)) {
      pendingReplies.get(message.id)?.(message);
      pendingReplies.delete(message.id);
      return;
    }
    for (const waiter of eventWaiters) {
      if (!waiter.matches(message)) continue;
      eventWaiters.delete(waiter);
      waiter.resolve(message);
      return;
    }
    events.push(message);
  });

  await once(socket, "open");

  const request = (op: number, data?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const id = String(++nextId);
      const timer = setTimeout(
        () => reject(new Error(`No reply to voice opcode ${op}`)),
        REPLY_TIMEOUT_MS,
      );
      pendingReplies.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.ok) resolve(reply.data);
        else reject(new Error(reply.error?.code ?? "Voice request failed"));
      });
      socket.send(JSON.stringify({ id, op, data }));
    });

  const waitForEvent = (
    matches: (event: VoiceReply) => boolean,
    timeoutMs = REPLY_TIMEOUT_MS,
  ) => {
    const index = events.findIndex(matches);
    if (index !== -1) return Promise.resolve(events.splice(index, 1)[0]);
    return new Promise<VoiceReply>((resolve, reject) => {
      const waiter = {
        matches,
        resolve: (event: VoiceReply) => {
          clearTimeout(timer);
          resolve(event);
        },
      };
      const timer = setTimeout(() => {
        eventWaiters.delete(waiter);
        reject(new Error("Timed out waiting for a voice event"));
      }, timeoutMs);
      eventWaiters.add(waiter);
    });
  };

  const { rtpCapabilities } = await request(VoiceOpcodes.VoiceAuthenticate, {
    token,
  });
  const device = new mediasoupClient.Device({ handlerName: "Chrome111" });
  await device.load({ routerRtpCapabilities: rtpCapabilities });
  await request(VoiceOpcodes.VoiceSetRTPCapabilities, {
    rtpCapabilities: device.recvRtpCapabilities,
  });

  const connectOnDemand = (transport: mediasoupClient.types.Transport) =>
    transport.on("connect", ({ dtlsParameters }, callback, errback) => {
      request(VoiceOpcodes.VoiceConnectTransport, {
        transportId: transport.id,
        dtlsParameters,
      })
        .then(() => callback())
        .catch((error: Error) => errback(error));
    });

  const receiveOptions = await request(VoiceOpcodes.VoiceCreateTransport, {
    direction: "receive",
  });
  const receiveTransport = device.createRecvTransport(
    receiveOptions.transportOptions,
  );
  connectOnDemand(receiveTransport);

  const sendOptions = await request(VoiceOpcodes.VoiceCreateTransport, {
    direction: "send",
  });
  const sendTransport = device.createSendTransport(
    sendOptions.transportOptions,
  );
  connectOnDemand(sendTransport);
  sendTransport.on(
    "produce",
    ({ kind, rtpParameters, appData }, callback, errback) => {
      request(VoiceOpcodes.VoiceProduce, {
        transportId: sendTransport.id,
        kind,
        rtpParameters,
        appData,
      })
        .then((data: { producerId: string }) =>
          callback({ id: data.producerId }),
        )
        .catch((error: Error) => errback(error));
    },
  );

  const every = (intervalMs: number, tick: () => void) => {
    const timer = setInterval(tick, intervalMs);
    timers.add(timer);
  };

  const produceAudio = async () => {
    const source = new nonstandard.RTCAudioSource();
    let phase = 0;
    const pump = () => {
      const samples = new Int16Array(FRAME_SAMPLES);
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        samples[i] = Math.round(Math.sin(phase) * 8_000);
        phase += (2 * Math.PI * 440) / SAMPLE_RATE;
      }
      source.onData({
        samples,
        sampleRate: SAMPLE_RATE,
        bitsPerSample: 16,
        channelCount: 1,
        numberOfFrames: FRAME_SAMPLES,
      });
    };
    every(10, pump);
    const producer = await sendTransport.produce({
      track: source.createTrack(),
      appData: { mediaKind: "audio" },
      stopTracks: false,
    });
    return producer.id;
  };

  const produceCamera = async () => {
    const source = new nonstandard.RTCVideoSource();
    const frameBytes = VIDEO_WIDTH * VIDEO_HEIGHT * 1.5;
    every(33, () =>
      source.onFrame({
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        data: new Uint8ClampedArray(frameBytes).fill(128),
      }),
    );
    const producer = await sendTransport.produce({
      track: source.createTrack(),
      appData: { mediaKind: "camera" },
      stopTracks: false,
    });
    return producer.id;
  };

  const receive = async (producerId: string): Promise<ReceivedStream> => {
    const { consumerOptions } = await request(VoiceOpcodes.VoiceConsume, {
      producerId,
    });
    const consumer = await receiveTransport.consume(consumerOptions);
    await request(VoiceOpcodes.VoiceResumeConsumer, {
      consumerId: consumer.id,
    });

    let loudAudioFrames = 0;
    let videoFrames = 0;
    if (consumer.kind === "audio") {
      const sink = new nonstandard.RTCAudioSink(consumer.track);
      sink.ondata = (frame) => {
        if (frame.samples.some((sample) => Math.abs(sample) > LOUD_SAMPLE))
          loudAudioFrames += 1;
      };
      stopSinks.push(() => sink.stop());
    } else {
      const sink = new nonstandard.RTCVideoSink(consumer.track);
      sink.onframe = () => {
        videoFrames += 1;
      };
      stopSinks.push(() => sink.stop());
    }

    return {
      producerId,
      loudAudioFrames: () => loudAudioFrames,
      videoFrames: () => videoFrames,
    };
  };

  return {
    closed,
    waitForEvent,
    produceAudio,
    produceCamera,
    receive,
    close: async () => {
      for (const timer of timers) clearInterval(timer);
      for (const stopSink of stopSinks) stopSink();
      sendTransport.close();
      receiveTransport.close();
      if (socket.readyState !== socket.CLOSED) {
        socket.close(1000);
        await closed;
      }
    },
  };
};

export type VoiceMediaConnection = Awaited<
  ReturnType<typeof connectVoiceMedia>
>;
