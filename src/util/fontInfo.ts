import type { FontLicenseKind } from "@mutualzz/types";
import { create } from "fontkit";

export interface FontFileInfo {
  familyName: string | null;
  restricted: boolean;
  licenseKind: FontLicenseKind;
  licenseUrl: string | null;
  licenseText: string | null;
}

interface EmbeddingFlags {
  noEmbedding?: boolean;
  viewOnly?: boolean;
  editable?: boolean;
}

const LICENSE_TEXT_LIMIT = 2000;
const NAME_LIMIT = 100;

const OPEN_LICENSE_PATTERNS: { kind: FontLicenseKind; pattern: RegExp }[] = [
  {
    kind: "ofl",
    pattern: /open font license|openfontlicense\.org|scripts\.sil\.org\/ofl/i,
  },
  { kind: "apache", pattern: /apache license|apache\.org\/licenses/i },
  {
    kind: "ufl",
    pattern: /ubuntu font licen[cs]e|ubuntu\.com\/(ufl|licen[cs]e)/i,
  },
  {
    kind: "cc0",
    pattern: /\bcc0\b|creativecommons\.org\/publicdomain\/zero|public domain/i,
  },
];

export const detectFontLicense = (
  licenseText: string | null,
  licenseUrl: string | null,
): FontLicenseKind => {
  const searchText = [licenseText, licenseUrl].filter(Boolean).join("\n");
  if (!searchText) return "unknown";

  const match = OPEN_LICENSE_PATTERNS.find(({ pattern }) =>
    pattern.test(searchText),
  );
  return match?.kind ?? "unknown";
};

export const isEmbeddingRestricted = (flags: EmbeddingFlags | undefined) =>
  !!flags?.noEmbedding && !flags.viewOnly && !flags.editable;

const cleanText = (value: string | null | undefined, limit: number) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
};

const cleanUrl = (value: string | null | undefined) => {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
};

export const readFontFileInfo = (buffer: Uint8Array): FontFileInfo | null => {
  try {
    const font = create(buffer);
    const licenseText = cleanText(font.getName("license"), LICENSE_TEXT_LIMIT);
    const licenseUrl = cleanUrl(font.getName("licenseURL"));

    return {
      familyName: cleanText(font.familyName, NAME_LIMIT),
      restricted: isEmbeddingRestricted(font["OS/2"]?.fsType),
      licenseKind: detectFontLicense(licenseText, licenseUrl),
      licenseUrl,
      licenseText,
    };
  } catch {
    return null;
  }
};
