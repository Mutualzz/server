import ort from "onnxruntime-node";
import sharp from "sharp";
import { parentPort, workerData } from "node:worker_threads";

interface DetectorWorkerData {
  modelPath: string;
  threads: number;
}

interface ScoreRequest {
  requestId: number;
  image: Uint8Array;
}

const IMAGE_SIZE = 448;
const MEAN = [0.48145466, 0.4578275, 0.40821073];
const STD = [0.26862954, 0.26130258, 0.27577711];
const MEDIUM_INDEX = 2;
const HIGH_INDEX = 3;

const { modelPath, threads } = workerData as DetectorWorkerData;
const port = parentPort;
if (!port) throw new Error("detectorWorker must run in a worker thread");

const session = await ort.InferenceSession.create(modelPath, {
  intraOpNumThreads: threads,
  interOpNumThreads: 1,
});
const inputName = session.inputNames[0];

const toTensor = async (image: Uint8Array) => {
  const pixels = await sharp(image, { animated: false })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize(IMAGE_SIZE, IMAGE_SIZE, { fit: "fill", kernel: "cubic" })
    .removeAlpha()
    .raw()
    .toBuffer();

  const planeSize = IMAGE_SIZE * IMAGE_SIZE;
  const floats = new Float32Array(3 * planeSize);
  for (let i = 0; i < planeSize; i++) {
    for (let channel = 0; channel < 3; channel++) {
      floats[channel * planeSize + i] =
        (pixels[i * 3 + channel] / 255 - MEAN[channel]) / STD[channel];
    }
  }

  return new ort.Tensor("float32", floats, [1, 3, IMAGE_SIZE, IMAGE_SIZE]);
};

const softmax = (logits: number[]) => {
  const highest = Math.max(...logits);
  const weights = logits.map((logit) => Math.exp(logit - highest));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((weight) => weight / total);
};

const score = async (image: Uint8Array) => {
  const output = await session.run({ [inputName]: await toTensor(image) });
  const logits = Array.from(Object.values(output)[0].data as Float32Array);
  const probabilities = softmax(logits);
  return {
    high: probabilities[HIGH_INDEX],
    nsfw: probabilities[MEDIUM_INDEX] + probabilities[HIGH_INDEX],
  };
};

port.on("message", (request: ScoreRequest) => {
  score(request.image)
    .then((scores) =>
      port.postMessage({ requestId: request.requestId, scores }),
    )
    .catch((error: unknown) =>
      port.postMessage({
        requestId: request.requestId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
});

port.postMessage({ ready: true });
