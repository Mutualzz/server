import { createHash } from "node:crypto";
import { extractImages, getDocumentProxy } from "unpdf";

const MAX_PDF_PAGES = 500;
const MAX_PDF_IMAGES = 300;
const MIN_SCANNED_PIXELS = 32 * 32;

export class UnscannablePdfError extends Error {}

export const isPdfBuffer = (head: Buffer) =>
  head.subarray(0, 5).toString("latin1") === "%PDF-";

export async function* extractPdfImages(pdfBuffer: Buffer) {
  let document: Awaited<ReturnType<typeof getDocumentProxy>>;
  try {
    document = await getDocumentProxy(new Uint8Array(pdfBuffer));
  } catch (error) {
    throw new UnscannablePdfError(`PDF could not be opened: ${String(error)}`);
  }

  try {
    if (document.numPages > MAX_PDF_PAGES)
      throw new UnscannablePdfError(
        `PDF has ${document.numPages} pages, the limit is ${MAX_PDF_PAGES}`,
      );

    const seenImageHashes = new Set<string>();

    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      let pageImages: Awaited<ReturnType<typeof extractImages>>;
      try {
        pageImages = await extractImages(document, pageNumber, {
          format: "png",
        });
      } catch (error) {
        throw new UnscannablePdfError(
          `Images on page ${pageNumber} could not be read: ${String(error)}`,
        );
      }

      for (const image of pageImages) {
        if (image.width * image.height < MIN_SCANNED_PIXELS) continue;

        const imageHash = createHash("sha256").update(image.data).digest("hex");
        if (seenImageHashes.has(imageHash)) continue;
        seenImageHashes.add(imageHash);

        if (seenImageHashes.size > MAX_PDF_IMAGES)
          throw new UnscannablePdfError(
            `PDF has more than ${MAX_PDF_IMAGES} images`,
          );

        yield Buffer.from(image.data);
      }
    }
  } finally {
    await document.loadingTask.destroy();
  }
}
