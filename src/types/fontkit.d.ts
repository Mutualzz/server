declare module "fontkit" {
  interface FontEmbeddingFlags {
    noEmbedding?: boolean;
    viewOnly?: boolean;
    editable?: boolean;
    noSubsetting?: boolean;
    bitmapOnly?: boolean;
  }

  interface Font {
    familyName: string | null;
    fullName: string | null;
    getName(key: string, lang?: string): string | null;
    "OS/2"?: { fsType?: FontEmbeddingFlags };
  }

  export function create(
    buffer: Buffer | Uint8Array,
    postscriptName?: string,
  ): Font;
}
