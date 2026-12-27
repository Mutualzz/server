import { isJxl } from "./jxl/header.ts";

const NCMEC_BASE =
  process.env.NODE_ENV === "production"
    ? "https://report.cybertip.org/ispws"
    : "https://exttest.cybertip.org/ispws";

export const hasNcmecCredentials = () =>
  Boolean(process.env.NCMEC_USER && process.env.NCMEC_PASS);

const NCMEC_AUTH = Buffer.from(
  `${process.env.NCMEC_USER}:${process.env.NCMEC_PASS}`,
).toString("base64");

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/apng",
  "image/gif",
  "image/webp",
  "image/jxl",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "application/pdf",
  "text/plain",
  "font/woff2",
  "font/woff",
  "font/ttf",
  "font/otf",
  "font/sfnt",
  "application/font-woff2",
  "application/font-woff",
  "application/font-sfnt",
  "application/x-font-woff",
  "application/x-font-ttf",
  "application/x-font-otf",
  "application/octet-stream",
]);

const MAX_FILE_SIZE = 100 * 1024 * 1024; // 100 MB

const FONT_SIGNATURES: Buffer[] = [
  Buffer.from("wOFF", "ascii"),
  Buffer.from("wOF2", "ascii"),
  Buffer.from("OTTO", "ascii"),
  Buffer.from("true", "ascii"),
  Buffer.from("typ1", "ascii"),
  Buffer.from([0x00, 0x01, 0x00, 0x00]),
];

export const isFontBuffer = (buffer: Buffer): boolean =>
  FONT_SIGNATURES.some((sig) => buffer.subarray(0, sig.length).equals(sig));

const startsWithBytes = (buffer: Buffer, bytes: number[], offset = 0) =>
  buffer.length >= offset + bytes.length &&
  bytes.every((byte, index) => buffer[offset + index] === byte);

const asciiAt = (buffer: Buffer, start: number, end: number) =>
  buffer.subarray(start, end).toString("latin1");

export const detectMediaType = (buffer: Buffer): string | null => {
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (isJxl(buffer)) return "image/jxl";
  if (startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (asciiAt(buffer, 0, 4) === "GIF8") return "image/gif";
  if (startsWithBytes(buffer, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (asciiAt(buffer, 0, 4) === "OggS") return "audio/ogg";
  if (asciiAt(buffer, 0, 3) === "ID3") return "audio/mpeg";

  if (asciiAt(buffer, 0, 4) === "RIFF") {
    const format = asciiAt(buffer, 8, 12);
    if (format === "WEBP") return "image/webp";
    if (format === "WAVE") return "audio/wav";
  }

  if (asciiAt(buffer, 4, 8) === "ftyp") {
    const brand = asciiAt(buffer, 8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand.startsWith("hei") || brand.startsWith("mif")) return "image/heic";
    return "video/mp4";
  }

  return null;
};

const FONT_MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
};

export const fontMimeTypeForFilename = (filename: string) =>
  FONT_MIME_TYPES_BY_EXTENSION[
    filename.split(".").pop()?.toLowerCase() ?? ""
  ] ?? null;

export const validateAttachment = (
  mimetype: string,
  size: number,
): { ok: boolean; reason?: string } => {
  if (!ALLOWED_MIME_TYPES.has(mimetype))
    return { ok: false, reason: "File type not allowed" };

  if (size > MAX_FILE_SIZE)
    return { ok: false, reason: "File exceeds 100 MB limit" };

  return { ok: true };
};

// PhotoDNA Hash Scan - TODO: Remember to add this back in when onboarded to PhotoDNA
export const checkPhotoDNA = async (buffer: Buffer): Promise<boolean> => {
  const res = await fetch(
    "https://api.microsoftphotodna.com/image/v1.0/match",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "Ocp-Apim-Subscription-Key": process.env.PHOTODNA_KEY!,
      },
      body: Buffer.from(buffer),
    },
  );

  const data = await res.json();
  return data.isMatch === true;
};

// Arachnid Shield hash scan
const ARACHNID_NO_MATCH = "no-known-match";

export const checkArachnid = async (
  content: Buffer | Blob,
  mimetype: string,
): Promise<boolean> => {
  const credentials = Buffer.from(
    `${process.env.ARACHNID_USER}:${process.env.ARACHNID_PASS}`,
  ).toString("base64");

  const res = await fetch("https://shield.projectarachnid.com/v1/media", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": mimetype,
    },
    body: content instanceof Blob ? content : Buffer.from(content),
  });

  if (!res.ok) throw new Error(`Arachnid responded ${res.status}`);

  const data = await res.json();
  if (typeof data.classification !== "string")
    throw new Error("Arachnid response is missing classification");

  return data.classification !== ARACHNID_NO_MATCH;
};

const escapeXml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const readXmlTag = (body: string, tag: string) =>
  body.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];

const expectNcmecSuccess = async (response: Response, step: string) => {
  const body = await response.text();
  if (!response.ok || readXmlTag(body, "responseCode") !== "0")
    throw new Error(`NCMEC ${step} failed (${response.status}): ${body}`);
  return body;
};

const xmlHeaders = {
  Authorization: `Basic ${NCMEC_AUTH}`,
  "Content-Type": "application/xml",
  Accept: "application/xml",
};

const postReportIdForm = (path: string, reportId: string) =>
  fetch(`${NCMEC_BASE}/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${NCMEC_AUTH}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ id: reportId }),
  });

export const reportToNCMEC = async (opts: {
  userId: string;
  username: string;
  email: string;
  ipAddress: string;
  uploadedAt: string;
  buffer: Buffer;
  filename: string;
  additionalInfo?: string;
}): Promise<string> => {
  const additionalInfoXml = opts.additionalInfo
    ? `\n  <additionalInfo>${escapeXml(opts.additionalInfo)}</additionalInfo>`
    : "";

  const submitXml = `<?xml version="1.0" encoding="UTF-8"?>
<report>
  <incidentSummary>
    <incidentType>Child Pornography (possession, manufacture, and distribution)</incidentType>
    <incidentDateTime>${opts.uploadedAt}</incidentDateTime>
  </incidentSummary>
  <reporter>
    <reportingPerson><email>trust-safety@mutualzz.com</email></reportingPerson>
  </reporter>
  <personOrUserReported>
    <personOrUserReportedPerson><email>${escapeXml(opts.email)}</email></personOrUserReportedPerson>
    <espIdentifier>${escapeXml(opts.userId)}</espIdentifier>
    <screenName>${escapeXml(opts.username)}</screenName>
    <ipCaptureEvent>
      <ipAddress>${escapeXml(opts.ipAddress)}</ipAddress>
      <eventName>Upload</eventName>
      <dateTime>${opts.uploadedAt}</dateTime>
    </ipCaptureEvent>
  </personOrUserReported>${additionalInfoXml}
</report>`;

  const submitBody = await expectNcmecSuccess(
    await fetch(`${NCMEC_BASE}/submit`, {
      method: "POST",
      headers: xmlHeaders,
      body: submitXml,
    }),
    "submit",
  );
  const reportId = readXmlTag(submitBody, "reportId");
  if (!reportId)
    throw new Error(`NCMEC submit returned no reportId: ${submitBody}`);

  try {
    const form = new FormData();
    form.append("id", reportId);
    form.append("file", new Blob([Buffer.from(opts.buffer)]), opts.filename);
    const uploadBody = await expectNcmecSuccess(
      await fetch(`${NCMEC_BASE}/upload`, {
        method: "POST",
        headers: { Authorization: `Basic ${NCMEC_AUTH}` },
        body: form,
      }),
      "upload",
    );
    const fileId = readXmlTag(uploadBody, "fileId");
    if (!fileId)
      throw new Error(`NCMEC upload returned no fileId: ${uploadBody}`);

    const fileDetailsXml = `<?xml version="1.0" encoding="UTF-8"?>
<fileDetails>
  <reportId>${reportId}</reportId>
  <fileId>${escapeXml(fileId)}</fileId>
  <originalFileName>${escapeXml(opts.filename)}</originalFileName>
  <uploadedToEspTimestamp>${opts.uploadedAt}</uploadedToEspTimestamp>
  <fileViewedByEsp>false</fileViewedByEsp>
  <publiclyAvailable>false</publiclyAvailable>
</fileDetails>`;
    await expectNcmecSuccess(
      await fetch(`${NCMEC_BASE}/fileinfo`, {
        method: "POST",
        headers: xmlHeaders,
        body: fileDetailsXml,
      }),
      "fileinfo",
    );

    await expectNcmecSuccess(
      await postReportIdForm("finish", reportId),
      "finish",
    );
  } catch (error) {
    await postReportIdForm("retract", reportId).catch(() => undefined);
    throw error;
  }

  return reportId;
};
