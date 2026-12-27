const CODESTREAM_SIGNATURE = Buffer.from([0xff, 0x0a]);
const CONTAINER_SIGNATURE = Buffer.from([
  0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a,
]);
const PARTIAL_CODESTREAM_INDEX_BYTES = 4;
const DEFAULT_TICKS_PER_SECOND = 100;

type IntegerChoice = [bits: number, offset: number];

const SIZE_CHOICES: IntegerChoice[] = [
  [9, 1],
  [13, 1],
  [18, 1],
  [30, 1],
];
const TICKS_NUMERATOR_CHOICES: IntegerChoice[] = [
  [0, 100],
  [0, 1000],
  [10, 1],
  [30, 1],
];
const TICKS_DENOMINATOR_CHOICES: IntegerChoice[] = [
  [0, 1],
  [0, 1001],
  [8, 1],
  [10, 1],
];

const startsWith = (buffer: Buffer, signature: Buffer) =>
  buffer.subarray(0, signature.length).equals(signature);

export const isJxl = (buffer: Buffer) =>
  startsWith(buffer, CODESTREAM_SIGNATURE) ||
  startsWith(buffer, CONTAINER_SIGNATURE);

const findCodestream = (buffer: Buffer): Buffer | null => {
  if (startsWith(buffer, CODESTREAM_SIGNATURE)) return buffer;
  if (!startsWith(buffer, CONTAINER_SIGNATURE)) return null;

  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const shortSize = buffer.readUInt32BE(offset);
    const boxType = buffer.toString("latin1", offset + 4, offset + 8);
    let headerSize = 8;
    let boxSize = shortSize;

    if (shortSize === 1) {
      if (offset + 16 > buffer.length) return null;
      headerSize = 16;
      boxSize = Number(buffer.readBigUInt64BE(offset + 8));
    } else if (shortSize === 0) boxSize = buffer.length - offset;

    if (boxSize < headerSize) return null;
    const content = buffer.subarray(offset + headerSize, offset + boxSize);
    if (boxType === "jxlc") return content;
    if (boxType === "jxlp")
      return content.subarray(PARTIAL_CODESTREAM_INDEX_BYTES);
    offset += boxSize;
  }
  return null;
};

const createBitReader = (buffer: Buffer) => {
  let position = 0;

  const readBits = (count: number) => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = buffer[position >> 3];
      if (byte === undefined) throw new RangeError("JXL header is truncated");
      value += ((byte >> (position & 7)) & 1) * 2 ** i;
      position++;
    }
    return value;
  };

  const readFlag = () => readBits(1) === 1;

  const readInteger = (choices: IntegerChoice[]) => {
    const [bits, offset] = choices[readBits(2)];
    return readBits(bits) + offset;
  };

  return { readBits, readFlag, readInteger };
};

type BitReader = ReturnType<typeof createBitReader>;

const skipSize = (reader: BitReader) => {
  const isSmall = reader.readFlag();
  const skipSide = () =>
    isSmall ? reader.readBits(5) : reader.readInteger(SIZE_CHOICES);

  skipSide();
  const aspectRatio = reader.readBits(3);
  if (aspectRatio === 0) skipSide();
};

export const readTicksPerSecond = (buffer: Buffer): number => {
  const codestream = findCodestream(buffer);
  if (!codestream) return DEFAULT_TICKS_PER_SECOND;

  try {
    const reader = createBitReader(
      codestream.subarray(CODESTREAM_SIGNATURE.length),
    );
    skipSize(reader);

    const usesDefaults = reader.readFlag();
    if (usesDefaults) return DEFAULT_TICKS_PER_SECOND;
    const hasExtraFields = reader.readFlag();
    if (!hasExtraFields) return DEFAULT_TICKS_PER_SECOND;

    reader.readBits(3);
    const hasIntrinsicSize = reader.readFlag();
    if (hasIntrinsicSize) skipSize(reader);
    const hasPreview = reader.readFlag();
    if (hasPreview) return DEFAULT_TICKS_PER_SECOND;
    const hasAnimation = reader.readFlag();
    if (!hasAnimation) return DEFAULT_TICKS_PER_SECOND;

    const numerator = reader.readInteger(TICKS_NUMERATOR_CHOICES);
    const denominator = reader.readInteger(TICKS_DENOMINATOR_CHOICES);
    return numerator / denominator;
  } catch {
    return DEFAULT_TICKS_PER_SECOND;
  }
};
