import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const getEncryptionKey = () => {
  const key = Buffer.from(
    process.env.QUARANTINE_ENCRYPTION_KEY ?? "",
    "base64",
  );
  if (key.length !== 32)
    throw new Error("QUARANTINE_ENCRYPTION_KEY must be 32 bytes (base64)");
  return key;
};

export const encryptForQuarantine = (plaintext: Buffer) => {
  const initializationVector = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    initializationVector,
  );
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([initializationVector, cipher.getAuthTag(), ciphertext]);
};

export const decryptFromQuarantine = (stored: Uint8Array) => {
  const payload = Buffer.from(stored);
  const initializationVector = payload.subarray(0, 12);
  const authTag = payload.subarray(12, 28);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    initializationVector,
  );
  decipher.setAuthTag(authTag);
  return Buffer.concat([
    decipher.update(payload.subarray(28)),
    decipher.final(),
  ]);
};
