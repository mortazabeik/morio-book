import initWasm, { LiteParse, OcriaNano } from "@llamaindex/liteparse-wasm";
import wasmUrl from "@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm?url";

// Tune the OCR overlay here: a font-size multiplier and a page-coordinate pixel offset.
export const OCR_FONT_SIZE_RATIO = 0.88;
export const OCR_TOP_OFFSET_PX = 0;

let modelPromise: Promise<OcriaNano> | null = null;
let wasmPromise: Promise<unknown> | null = null;

async function getOcrModel() {
  wasmPromise ??= initWasm({ module_or_path: wasmUrl });
  await wasmPromise;
  modelPromise ??= OcriaNano.fromUrl({
    baseUrl: "/ocria-nano",
    scripts: ["latin", "rtl"],
    layout: true,
    verify: false,
  }).catch((error: unknown) => {
    modelPromise = null;
    throw error;
  });
  return modelPromise;
}

function dataUrlToBytes(dataUrl: string) {
  const encoded = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export type OfflineOcrPart = {
  text: string;
  rect: { left: number; top: number; width: number; height: number };
  fontSize: number;
};

export type OfflineOcrItem = {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
  parts: OfflineOcrPart[];
};

export type OfflineLayoutRegion = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export async function segmentPdfPage(source: string | ArrayBuffer, pageNumber: number, pageWidth: number, pageHeight: number) {
  const model = await getOcrModel();
  const parser = LiteParse.withOcriaNano({
    ocrEnabled: false,
    outputFormat: "json",
    extractBlocks: true,
    quiet: true,
  }, model);
  try {
    const pdfBytes = source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : new Uint8Array(await (await fetch(source)).arrayBuffer());
    const result = await parser.parse(pdfBytes);
    const parsedPage = result.pages[pageNumber - 1];
    if (!parsedPage) return [] as OfflineLayoutRegion[];

    const scaleX = pageWidth / Math.max(parsedPage.width, 1);
    const scaleY = pageHeight / Math.max(parsedPage.height, 1);
    const blocks = (parsedPage as typeof parsedPage & {
      blocks?: Array<{ kind?: unknown; bbox?: unknown; x?: unknown; y?: unknown; width?: unknown; height?: unknown }>;
    }).blocks ?? [];
    return blocks.flatMap((block) => {
      if (["figure", "image", "picture", "rule", "table"].includes(String(block.kind).toLowerCase())) return [];
      const bboxValue = block.bbox;
      const bboxArray = Array.isArray(bboxValue) ? bboxValue : null;
      const bounds = bboxValue && typeof bboxValue === "object" && !bboxArray
        ? bboxValue as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; left?: unknown; top?: unknown; w?: unknown; h?: unknown }
        : block as { x?: unknown; y?: unknown; width?: unknown; height?: unknown; left?: unknown; top?: unknown; w?: unknown; h?: unknown };
      const x = Number(bboxArray?.[0] ?? bounds.x ?? bounds.left);
      const y = Number(bboxArray?.[1] ?? bounds.y ?? bounds.top);
      const width = Number(bboxArray?.[2] ?? bounds.width ?? bounds.w);
      const height = Number(bboxArray?.[3] ?? bounds.height ?? bounds.h);
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return [];
      return [{ left: x * scaleX, top: y * scaleY, width: width * scaleX, height: height * scaleY }];
    });
  } finally {
    parser.free();
  }
}

export async function recognizePageImage(dataUrl: string, pageWidth: number, pageHeight: number) {
  const model = await getOcrModel();
  const parser = LiteParse.withOcriaNano({
    ocrEnabled: true,
    ocrLanguage: "eng",
    outputFormat: "json",
    extractBlocks: true,
    quiet: true,
    dpi: 150,
  }, model);
  try {
    const result = await parser.parse(dataUrlToBytes(dataUrl));
    const parsedPage = result.pages[0];
    if (!parsedPage) return { text: "", items: [] as OfflineOcrItem[] };

    const scaleX = pageWidth / Math.max(parsedPage.width, 1);
    const scaleY = pageHeight / Math.max(parsedPage.height, 1);
    const lines = parsedPage.textItems.map((item) => {
      const detectedFontSize = (item.fontSize ?? item.height ?? 12) * scaleY;
      const fontCorrection = OCR_FONT_SIZE_RATIO;
      return {
        text: item.text.replace(/\s+/g, " ").trim(),
        left: item.x * scaleX,
        top: item.y * scaleY + OCR_TOP_OFFSET_PX,
        width: item.width * scaleX,
        height: item.height * scaleY,
        fontSize: Math.max(detectedFontSize * fontCorrection, 5),
      };
    });
    const layoutBlocks = (parsedPage as typeof parsedPage & {
      blocks?: Array<Record<string, unknown>>;
    }).blocks ?? [];
    const groups: number[][] = [];
    const used = new Set<number>();

    for (const block of layoutBlocks) {
      if (block.kind === "figure" || block.kind === "rule") continue;
      const indices = block.textItemIndices ?? block.text_item_indices;
      if (!Array.isArray(indices)) continue;
      const group = indices.filter((index): index is number =>
        Number.isInteger(index) && index >= 0 && index < lines.length && Boolean(lines[index]?.text) && !used.has(index),
      );
      if (group.length) {
        group.forEach((index) => used.add(index));
        groups.push(group);
      }
    }
    lines.forEach((line, index) => {
      if (line.text && !used.has(index)) groups.push([index]);
    });

    const items = groups.map((indices) => {
      const rtl = indices.filter((index) => /[\u0600-\u06ff]/.test(lines[index].text)).length * 2 >= indices.length;
      const ordered = indices.map((index) => ({ ...lines[index], index })).sort((left, right) => {
        const verticalDifference = left.top - right.top;
        if (Math.abs(verticalDifference) > 0.5 * Math.min(left.height, right.height)) return verticalDifference;
        return rtl ? right.left - left.left : left.left - right.left;
      });
      let text = "";
      for (const line of ordered) {
        if (!text) text = line.text;
        else if (/[A-Za-z]-$/.test(text) && /^[a-z]/.test(line.text)) text = text.slice(0, -1) + line.text;
        else text += ` ${line.text}`;
      }
      const left = Math.min(...ordered.map((line) => line.left));
      const top = Math.min(...ordered.map((line) => line.top));
      const right = Math.max(...ordered.map((line) => line.left + line.width));
      const bottom = Math.max(...ordered.map((line) => line.top + line.height));
      return {
        text,
        left,
        top,
        width: right - left,
        height: bottom - top,
        fontSize: Math.max(5, Math.min(...ordered.map((line) => line.fontSize))),
        parts: ordered.map((line) => ({
          text: line.text,
          rect: { left: line.left, top: line.top, width: line.width, height: line.height },
          fontSize: line.fontSize,
        })),
      };
    });
    return {
      text: items.map((item) => item.text).join("\n\n"),
      items,
    };
  } finally {
    parser.free();
  }
}
