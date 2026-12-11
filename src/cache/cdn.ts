import { LRUCache } from "lru-cache";

const MEGABYTE = 1024 * 1024;

const imageBytes = (image: Uint8Array) => image.byteLength || 1;

export const avatarCache = new LRUCache<string, Uint8Array>({
  max: 300,
  maxSize: 64 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24, // 1 day
});

export const defaultAvatarCache = new LRUCache<string, Uint8Array>({
  max: 10,
  maxSize: 16 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24 * 365, // 1 year (because we barely update this, unless we change default avatars)
});

export const spaceIconCache = new LRUCache<string, Uint8Array>({
  max: 300,
  maxSize: 32 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24, // 1 day
});

export const channelIconCache = new LRUCache<string, Uint8Array>({
  max: 300,
  maxSize: 32 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24, // 1 day
});

export const roleIconCache = new LRUCache<string, Uint8Array>({
  max: 300,
  maxSize: 32 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24, // 1 day
});

export const expressionsCache = new LRUCache<string, Uint8Array>({
  max: 300,
  maxSize: 64 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24, // 1 day
});

export const profileImageCache = new LRUCache<string, Uint8Array>({
  max: 300,
  maxSize: 128 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24, // 1 day
});

export const themeBackgroundCache = new LRUCache<string, Uint8Array>({
  max: 200,
  maxSize: 128 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24,
});

export const externalImageCache = new LRUCache<string, Uint8Array>({
  max: 500,
  maxSize: 64 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 6,
});

export const badgeCache = new LRUCache<string, Uint8Array>({
  max: 100,
  maxSize: 16 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 10,
});

export const appIconCache = new LRUCache<string, Uint8Array>({
  max: 500,
  maxSize: 64 * MEGABYTE,
  sizeCalculation: imageBytes,
  ttl: 1000 * 60 * 60 * 24 * 365,
});
