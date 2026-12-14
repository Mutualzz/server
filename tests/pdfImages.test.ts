import assert from "node:assert/strict";
import { describe, test } from "node:test";
import sharp from "sharp";
import {
  extractPdfImages,
  isPdfBuffer,
  UnscannablePdfError,
} from "../src/util/pdfImages.ts";

const buildPdf = (
  pages: { jpeg?: Buffer; width?: number; height?: number }[],
) => {
  const objects: Buffer[] = [];
  const addObject = (content: Buffer | string) => {
    objects.push(
      typeof content === "string" ? Buffer.from(content, "latin1") : content,
    );
    return objects.length;
  };

  const pagesObjectId = 2;
  addObject("<< /Type /Catalog /Pages 2 0 R >>");
  addObject("");
  const pageIds: number[] = [];

  for (const page of pages) {
    let resources = "<< >>";
    let drawing = "";
    if (page.jpeg) {
      const imageId = addObject(
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`,
            "latin1",
          ),
          page.jpeg,
          Buffer.from("\nendstream", "latin1"),
        ]),
      );
      resources = `<< /XObject << /Im0 ${imageId} 0 R >> >>`;
      drawing = `q ${page.width} 0 0 ${page.height} 0 0 cm /Im0 Do Q`;
    }
    const contentId = addObject(
      `<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`,
    );
    pageIds.push(
      addObject(
        `<< /Type /Page /Parent ${pagesObjectId} 0 R /MediaBox [0 0 200 200] /Resources ${resources} /Contents ${contentId} 0 R >>`,
      ),
    );
  }

  objects[pagesObjectId - 1] = Buffer.from(
    `<< /Type /Pages /Kids [${pageIds.map((pageId) => `${pageId} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
    "latin1",
  );

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let length = chunks[0].length;
  objects.forEach((objectContent, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`, "latin1"),
      objectContent,
      Buffer.from("\nendobj\n", "latin1"),
    ]);
    chunks.push(chunk);
    length += chunk.length;
  });
  const xref = [
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
    ...offsets.map(
      (offset) => `${String(offset).padStart(10, "0")} 00000 n \n`,
    ),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
  ].join("");
  chunks.push(Buffer.from(xref, "latin1"));
  return Buffer.concat(chunks);
};

const makeJpeg = (width: number, height: number, red: number) =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: red, g: 40, b: 90 },
    },
  })
    .jpeg()
    .toBuffer();

const collect = async (pdf: Buffer) => {
  const images: Buffer[] = [];
  for await (const image of extractPdfImages(pdf)) images.push(image);
  return images;
};

describe("PDF image extraction", () => {
  test("recognizes a PDF header", () => {
    assert.equal(isPdfBuffer(Buffer.from("%PDF-1.7\n")), true);
    assert.equal(isPdfBuffer(Buffer.from("\x89PNG\r\n")), false);
  });

  test("returns each embedded image as a PNG", async () => {
    const pdf = buildPdf([
      { jpeg: await makeJpeg(64, 48, 200), width: 64, height: 48 },
      { jpeg: await makeJpeg(80, 80, 10), width: 80, height: 80 },
    ]);

    const images = await collect(pdf);

    assert.equal(images.length, 2);
    for (const image of images)
      assert.equal(image.subarray(1, 4).toString(), "PNG");
    const metadata = await sharp(images[0]).metadata();
    assert.equal(metadata.width, 64);
    assert.equal(metadata.height, 48);
  });

  test("skips the same image used on several pages", async () => {
    const jpeg = await makeJpeg(64, 64, 120);
    const pdf = buildPdf([
      { jpeg, width: 64, height: 64 },
      { jpeg, width: 64, height: 64 },
    ]);

    assert.equal((await collect(pdf)).length, 1);
  });

  test("skips tiny images", async () => {
    const pdf = buildPdf([
      { jpeg: await makeJpeg(8, 8, 50), width: 8, height: 8 },
    ]);
    assert.equal((await collect(pdf)).length, 0);
  });

  test("returns nothing for a PDF without images", async () => {
    assert.equal((await collect(buildPdf([{}]))).length, 0);
  });

  test("refuses a file that isn't a readable PDF", async () => {
    await assert.rejects(
      collect(Buffer.from("%PDF-1.4\nthis is not really a pdf")),
      UnscannablePdfError,
    );
  });
});
