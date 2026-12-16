import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type WheelEvent } from "react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import { cn } from "@/lib/utils";

export type OverlayRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type SelectionPayload = {
  text: string;
  mouseX: number;
  mouseY: number;
  rects: OverlayRect[];
};

export type PdfBookmark = {
  title: string;
  page: number | null;
  children: PdfBookmark[];
};

export type TextBlock = {
  text: string;
  rect: OverlayRect;
  parts?: Array<{ text: string; rect: OverlayRect; fontSize?: number }>;
  paragraphSignature?: string;

  fontSize: number;
  fontFamily: string;
  fontWeight: string;
  fontStyle: string;
  color: string;
};

type PdfViewerProps = {
  source: string | ArrayBuffer | null;
  page: number;
  zoom: number;
  pdfDarkMode: boolean;
  onZoomChange: (zoom: number) => void;
  onNumPages: (n: number) => void;
  onBookmarks?: (bookmarks: PdfBookmark[]) => void;
  onSelection: (payload: SelectionPayload | null) => void;
  onPageText?: (text: string) => void;
  onPageImage?: (imageDataUrl: string, pageWidth: number, pageHeight: number, pageNumber: number) => void;
  onTextItems?: (items: string[]) => void;
  onTextBlocks?: (blocks: TextBlock[], pageNumber: number) => void;
  translatedBlocks?: Array<TextBlock & { translation: string }> | null;
  ocrBlocks?: TextBlock[];
  className?: string;
};

export function PdfViewer({
  source,
  page,
  zoom,
  pdfDarkMode,
  onZoomChange,
  onNumPages,
  onBookmarks,
  onSelection,
  onPageText,
  onPageImage,
  onTextItems,
  onTextBlocks,
  translatedBlocks,
  ocrBlocks = [],
  className,
}: PdfViewerProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const ocrLayerRef = useRef<HTMLDivElement>(null);
  const pdfRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const onNumPagesRef = useRef(onNumPages);
  const onSelectionRef = useRef(onSelection);
  const onBookmarksRef = useRef(onBookmarks);
  const onPageTextRef = useRef(onPageText);
  const onTextItemsRef = useRef(onTextItems);
  onNumPagesRef.current = onNumPages;
  onSelectionRef.current = onSelection;
  onBookmarksRef.current = onBookmarks;
  onPageTextRef.current = onPageText;
  onTextItemsRef.current = onTextItems;
  const onTextBlocksRef = useRef(onTextBlocks);
  onTextBlocksRef.current = onTextBlocks;

  const [status, setStatus] = useState<"empty" | "loading" | "ready" | "error">("empty");
  const [error, setError] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState({ width: 396, height: 612 });
  const [fitScale, setFitScale] = useState(1);
  const [viewWidth, setViewWidth] = useState(0);
  const [docGen, setDocGen] = useState(0);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.clientWidth;
      setViewWidth(Math.round(width));
    });
    ro.observe(el);
    setViewWidth(Math.round(el.clientWidth));
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!source) {
      setStatus("empty");
      setError(null);
      pdfRef.current = null;
      return;
    }
    const src = source;
    let cancelled = false;
    let destroy: (() => void) | undefined;

    async function loadDoc() {
      setStatus("loading");
      setError(null);
      pdfRef.current = null;
      const pdfjs = await import("pdfjs-dist");
      pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
      const payload =
        typeof src === "string"
          ? { url: src }
          : { data: new Uint8Array(src.slice(0)) };
      const task = pdfjs.getDocument({
        ...payload,
        cMapUrl: "/cmaps/",
        cMapPacked: true,
        standardFontDataUrl: "/standard_fonts/",
      });
      destroy = () => {
        void task.destroy();
      };
      try {
        const pdf = await task.promise;
        if (cancelled) return;
        pdfRef.current = pdf;
        onNumPagesRef.current(pdf.numPages);
        const outline = await pdf.getOutline();
        const resolveBookmarks = async (items: any[]): Promise<PdfBookmark[]> => Promise.all((items ?? []).map(async (item) => {
          let bookmarkPage: number | null = null;
          if (item.dest) {
            try {
              const destination = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
              const ref = destination?.[0];
              if (ref) bookmarkPage = (await pdf.getPageIndex(ref)) + 1;
            } catch {
              bookmarkPage = null;
            }
          }
          return { title: String(item.title ?? "Untitled"), page: bookmarkPage, children: await resolveBookmarks(item.items) };
        }));
        onBookmarksRef.current?.(await resolveBookmarks(outline ?? []));
        setDocGen((n) => n + 1);
      } catch {
        if (cancelled) return;
        setStatus("error");
        setError("We could not open this file");
      }
    }

    void loadDoc();
    return () => {
      cancelled = true;
      destroy?.();
      pdfRef.current = null;
    };
  }, [source]);

  useEffect(() => {
    const loaded = pdfRef.current;
    if (!loaded || viewWidth < 80) return;
    let cancelled = false;

    async function renderPage(doc: PDFDocumentProxy) {
      setStatus("loading");
      const pdfjs = await import("pdfjs-dist");
      const pageNum = Math.min(Math.max(1, page), doc.numPages);
      let pdfPage: PDFPageProxy;
      try {
        pdfPage = await doc.getPage(pageNum);
      } catch {
        if (!cancelled) {
          setStatus("error");
          setError("This page is unavailable");
        }
        return;
      }
      if (cancelled) return;

      const available = Math.max(260, viewWidth - 40);
      const fitScale = available / pdfPage.getViewport({ scale: 1 }).width;
      const viewport = pdfPage.getViewport({ scale: 1 });
      setFitScale(fitScale);
      setPageSize({ width: viewport.width, height: viewport.height });

      const canvas = canvasRef.current;
      const textLayerDiv = textLayerRef.current;
      const pageEl = pageRef.current;
      if (!canvas || !textLayerDiv || !pageEl) return;

      const outputScale = (window.devicePixelRatio || 1) * fitScale;
      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;
      pageEl.style.setProperty("--total-scale-factor", "1");
      pageEl.style.width = `${Math.floor(viewport.width)}px`;
      pageEl.style.height = `${Math.floor(viewport.height)}px`;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      renderTaskRef.current?.cancel();
      const transform =
        outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;
  const renderTask = pdfPage.render({
  canvas,
  canvasContext: ctx,
  viewport,
  transform,
  });
  renderTaskRef.current = renderTask;

  try {
  await renderTask.promise;
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        if (name === "RenderingCancelledException" || cancelled) return;
        setStatus("error");
        setError("The page could not be rendered");
        return;
      }
      if (cancelled) return;

      const textContent = await pdfPage.getTextContent();
      if (cancelled) return;
      onPageImage?.(canvas.toDataURL("image/png"), viewport.width, viewport.height, page);
      textLayerDiv.innerHTML = "";
      textLayerDiv.style.width = `${viewport.width}px`;
      textLayerDiv.style.height = `${viewport.height}px`;
      const textLayer = new pdfjs.TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport,
      });
      await textLayer.render();
      if (cancelled) return;

      const pageBounds = pageEl.getBoundingClientRect();
      const coordinateScaleX = pageBounds.width / Math.max(viewport.width, 1);
      const coordinateScaleY = pageBounds.height / Math.max(viewport.height, 1);
      const renderedLines = Array.from(textLayerDiv.querySelectorAll<HTMLSpanElement>("span"))
        .filter((span) => (span.style.left || span.style.top) && Boolean(span.textContent?.trim()))
        .map((span) => {
          const text = (span.textContent ?? "").replace(/\s+/g, " ").trim();
          const bounds = span.getBoundingClientRect();
          const style = getComputedStyle(span);
          const rect = {
            left: (bounds.left - pageBounds.left) / coordinateScaleX,
            top: (bounds.top - pageBounds.top) / coordinateScaleY,
            width: bounds.width / coordinateScaleX,
            height: bounds.height / coordinateScaleY,
          };
          return {
            text,
            rect,
            fontSize: Math.max(4, Number.parseFloat(style.fontSize) || 8),
            fontFamily: style.fontFamily || "sans-serif",
            fontWeight: style.fontWeight || "400",
            fontStyle: style.fontStyle || "normal",
          };
        })
        .filter((line) => line.text);

      const blocks: TextBlock[] = [];
      for (const line of renderedLines) {
        const previous = blocks.at(-1);
        const previousPart = previous?.parts?.at(-1);
        const sameRow = Boolean(previousPart && Math.abs(line.rect.top - previousPart.rect.top) <= Math.min(line.rect.height, previousPart.rect.height) * 0.25);
        const gap = previous ? line.rect.top - (previous.rect.top + previous.rect.height) : 0;
        const paragraphBreak = Boolean(previous && !sameRow && gap > Math.max(previous.fontSize * 0.85, 6));

        if (!previous || paragraphBreak) {
          blocks.push({
            text: line.text,
            rect: line.rect,
            parts: [{ text: line.text, rect: line.rect, fontSize: line.fontSize }],
            paragraphSignature: `text-layer-${page}-${blocks.length}`,
            fontSize: line.fontSize,
            fontFamily: line.fontFamily,
            fontWeight: line.fontWeight,
            fontStyle: line.fontStyle,
            color: "currentColor",
          });
          continue;
        }

        previous.text = `${previous.text} ${line.text}`.replace(/\s+/g, " ").trim();
        previous.parts?.push({ text: line.text, rect: line.rect, fontSize: line.fontSize });
        const left = Math.min(previous.rect.left, line.rect.left);
        const top = Math.min(previous.rect.top, line.rect.top);
        const right = Math.max(previous.rect.left + previous.rect.width, line.rect.left + line.rect.width);
        const bottom = Math.max(previous.rect.top + previous.rect.height, line.rect.top + line.rect.height);
        previous.rect = { left, top, width: right - left, height: bottom - top };
      }

      onPageTextRef.current?.(renderedLines.map((line) => line.text).join(" ").replace(/\s+/g, " ").trim());
      onTextItemsRef.current?.(renderedLines.map((line) => line.text));
      onTextBlocksRef.current?.(blocks, page);
      setStatus("ready");
    }

    void renderPage(loaded);
    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
    };
  }, [docGen, page, viewWidth]);

  useEffect(() => {
    if (!translatedBlocks?.length) return;
    const isOcrTranslation = translatedBlocks.some((block) => block.paragraphSignature?.startsWith("ocr-"));
    const layer = isOcrTranslation ? ocrLayerRef.current : textLayerRef.current;
    if (!layer) return;

    const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLocaleLowerCase();
    const spans = Array.from(layer.querySelectorAll<HTMLSpanElement>("span"))
      .filter((span) => (span.style.left || span.style.top) && Boolean(span.textContent));
    const used = new Set<HTMLSpanElement>();
    const pageBox = pageRef.current?.getBoundingClientRect();
    const scale = pageBox && pageSize.width > 0 ? pageBox.width / pageSize.width : 1;
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    const canvasScaleX = canvas && pageSize.width > 0 ? canvas.width / pageSize.width : 1;
    const canvasScaleY = canvas && pageSize.height > 0 ? canvas.height / pageSize.height : 1;
    const modified: Array<{
      span: HTMLSpanElement;
      text: string;
      style: string | null;
      className: string | null;
      dir: string | null;
      ariaLabel: string | null;
      translation: string;
      baseFontSize: number;
      boxWidth: number;
      boxHeight: number;
    }> = [];

    const sampleColors = (rect: OverlayRect) => {
      const page = pageRef.current;
      const fallback = {
        background: page ? getComputedStyle(page).backgroundColor : "transparent",
        foreground: pdfDarkMode ? "var(--ink-on-dark)" : "var(--ink)",
      };
      if (!canvas || !context) return fallback;

      const x = Math.max(0, Math.min(canvas.width - 1, Math.floor((rect.left - 2) * canvasScaleX)));
      const y = Math.max(0, Math.min(canvas.height - 1, Math.floor((rect.top + rect.height / 2) * canvasScaleY)));
      const left = Math.max(0, Math.min(canvas.width - 1, Math.floor(rect.left * canvasScaleX)));
      const top = Math.max(0, Math.min(canvas.height - 1, Math.floor(rect.top * canvasScaleY)));
      const width = Math.max(1, Math.min(canvas.width - left, Math.ceil(rect.width * canvasScaleX)));
      const height = Math.max(1, Math.min(canvas.height - top, Math.ceil(rect.height * canvasScaleY)));
      try {
        const backgroundPixel = context.getImageData(x, y, 1, 1).data;
        const area = context.getImageData(left, top, width, height).data;
        const toRgb = (red: number, green: number, blue: number) => {
          const channel = (value: number) => pdfDarkMode ? Math.round(value * 0.1 + (255 - value) * 0.9) : value;
          return `rgb(${channel(red)} ${channel(green)} ${channel(blue)})`;
        };
        const background = [backgroundPixel[0], backgroundPixel[1], backgroundPixel[2]];
        let foreground = background;
        let strongestContrast = 0;
        const stepX = Math.max(1, Math.floor(width / 120));
        const stepY = Math.max(1, Math.floor(height / 24));
        for (let sampleY = 0; sampleY < height; sampleY += stepY) {
          for (let sampleX = 0; sampleX < width; sampleX += stepX) {
            const offset = (sampleY * width + sampleX) * 4;
            const pixel = [area[offset], area[offset + 1], area[offset + 2]];
            const contrast = pixel.reduce((sum, channel, index) => sum + Math.abs(channel - background[index]), 0);
            if (contrast > strongestContrast) {
              strongestContrast = contrast;
              foreground = pixel;
            }
          }
        }
        return {
          background: toRgb(background[0], background[1], background[2]),
          foreground: strongestContrast > 48 ? toRgb(foreground[0], foreground[1], foreground[2]) : fallback.foreground,
        };
      } catch {
        return fallback;
      }
    };

    for (const block of translatedBlocks) {
      if (!block.translation.trim()) continue;
      const sourceText = normalize(block.text);
      let span = spans.find((candidate) => !used.has(candidate) && normalize(candidate.textContent ?? "") === sourceText);
      let matchingSpans: HTMLSpanElement[] = [];
      if (pageBox) {
        matchingSpans = spans.filter((candidate) => {
          if (used.has(candidate)) return false;
          const bounds = candidate.getBoundingClientRect();
          const left = (bounds.left - pageBox.left) / scale;
          const top = (bounds.top - pageBox.top) / scale;
          const right = left + bounds.width / scale;
          const bottom = top + bounds.height / scale;
          const overlapX = Math.min(right, block.rect.left + block.rect.width) - Math.max(left, block.rect.left);
          const overlapY = Math.min(bottom, block.rect.top + block.rect.height) - Math.max(top, block.rect.top);
          return overlapX > 0.5 && overlapY > 0.5;
        });
      }
      if (span && !matchingSpans.includes(span)) matchingSpans.unshift(span);
      if (!matchingSpans.length && pageBox) {
        let nearestDistance = Number.POSITIVE_INFINITY;
        for (const candidate of spans) {
          if (used.has(candidate)) continue;
          const bounds = candidate.getBoundingClientRect();
          const left = (bounds.left - pageBox.left) / scale;
          const top = (bounds.top - pageBox.top) / scale;
          const distance = Math.abs(left - block.rect.left) + Math.abs(top - block.rect.top) * 1.5;
          if (distance < nearestDistance) {
            nearestDistance = distance;
            span = candidate;
          }
        }
        if (span) matchingSpans = [span];
      }
      if (!matchingSpans.length) continue;

      const measureContext = document.createElement("canvas").getContext("2d");
      const visualLines: Array<{ rect: OverlayRect; spans: HTMLSpanElement[]; centerY: number }> = [];
      const candidates = matchingSpans.map((candidate) => {
        const bounds = candidate.getBoundingClientRect();
        const rect = pageBox
          ? {
              left: (bounds.left - pageBox.left) / scale,
              top: (bounds.top - pageBox.top) / scale,
              width: bounds.width / scale,
              height: bounds.height / scale,
            }
          : block.rect;
        return { candidate, rect, centerY: rect.top + rect.height / 2 };
      }).sort((a, b) => a.centerY - b.centerY || a.rect.left - b.rect.left);
      for (const item of candidates) {
        const row = visualLines.find((line) =>
          Math.abs(line.centerY - item.centerY) <= Math.max(2, Math.min(line.rect.height, item.rect.height) * 0.35),
        );
        if (row) {
          row.spans.push(item.candidate);
          const right = Math.max(row.rect.left + row.rect.width, item.rect.left + item.rect.width);
          const bottom = Math.max(row.rect.top + row.rect.height, item.rect.top + item.rect.height);
          row.rect = {
            left: Math.min(row.rect.left, item.rect.left),
            top: Math.min(row.rect.top, item.rect.top),
            width: right - Math.min(row.rect.left, item.rect.left),
            height: bottom - Math.min(row.rect.top, item.rect.top),
          };
        } else {
          visualLines.push({ rect: item.rect, spans: [item.candidate], centerY: item.centerY });
        }
      }
      visualLines.sort((a, b) => a.rect.top - b.rect.top);
      const words = block.translation.trim().split(/\s+/u).filter(Boolean);
      const totalWordLength = words.reduce((sum, word) => sum + word.length, 0);
      const totalLineWidth = visualLines.reduce((sum, line) => sum + Math.max(line.rect.width, 1), 0);
      let wordIndex = 0;
      const translationLines = visualLines.map((line, lineIndex) => {
        if (lineIndex === visualLines.length - 1) return words.slice(wordIndex).join(" ");
        const targetCharacters = totalWordLength * (Math.max(line.rect.width, 1) / totalLineWidth);
        const lineWords: string[] = [];
        let lineCharacters = 0;
        const wordsToReserve = visualLines.length - lineIndex - 1;
        while (wordIndex < words.length - wordsToReserve && (lineCharacters < targetCharacters || !lineWords.length)) {
          const word = words[wordIndex++];
          lineWords.push(word);
          lineCharacters += word.length;
        }
        return lineWords.join(" ");
      });

      for (const [lineIndex, line] of visualLines.entries()) {
        const lineWords = (translationLines[lineIndex] ?? "").split(/\s+/u).filter(Boolean);
        const orderedSpans = line.spans
          .filter((candidate) => !used.has(candidate))
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        const totalSpanWidth = orderedSpans.reduce((sum, candidate) => sum + Math.max(candidate.getBoundingClientRect().width / scale, 1), 0);
        let lineWordIndex = 0;
        const spanTexts = orderedSpans.map((candidate, spanIndex) => {
          if (spanIndex === orderedSpans.length - 1) return lineWords.slice(lineWordIndex).join(" ");
          const candidateWidth = Math.max(candidate.getBoundingClientRect().width / scale, 1);
          const targetCharacters = lineWords.join("").length * (candidateWidth / totalSpanWidth);
          const chunk: string[] = [];
          let chunkCharacters = 0;
          const wordsToReserve = orderedSpans.length - spanIndex - 1;
          while (lineWordIndex < lineWords.length - wordsToReserve && (chunkCharacters < targetCharacters || !chunk.length)) {
            const word = lineWords[lineWordIndex++];
            chunk.push(word);
            chunkCharacters += word.length;
          }
          return chunk.join(" ");
        });

        for (const [spanIndex, candidate] of orderedSpans.entries()) {
          used.add(candidate);
          const lineText = spanTexts[spanIndex];
          const bounds = candidate.getBoundingClientRect();
          const availableWidth = Math.max(bounds.width / scale, 1);
          const computed = getComputedStyle(candidate);
          const lineFontSize = Number.parseFloat(computed.fontSize) || block.fontSize;
          let fittedFontSize = lineFontSize;
          if (measureContext && lineText) {
            measureContext.font = `${lineFontSize}px Vazirmatn, sans-serif`;
            const measuredWidth = measureContext.measureText(lineText).width;
            if (measuredWidth > availableWidth && measuredWidth > 0) {
              fittedFontSize = Math.max(1, lineFontSize * (availableWidth / measuredWidth));
            }
          }
          const colors = sampleColors({
            left: (bounds.left - (pageBox?.left ?? 0)) / scale,
            top: (bounds.top - (pageBox?.top ?? 0)) / scale,
            width: availableWidth,
            height: bounds.height / scale,
          });
          const text = candidate.textContent ?? "";
          modified.push({
            span: candidate,
            text,
            style: candidate.getAttribute("style"),
            className: candidate.getAttribute("class"),
            dir: candidate.getAttribute("dir"),
            ariaLabel: candidate.getAttribute("aria-label"),
            translation: lineText,
            baseFontSize: lineFontSize,
            boxWidth: availableWidth,
            boxHeight: bounds.height / scale,
          });
          candidate.classList.add("translated-inline");
          candidate.setAttribute("dir", "auto");
          candidate.setAttribute("aria-label", lineText || " ");
          const scaleX = Number.parseFloat(computed.getPropertyValue("--scale-x")) || 1;
          candidate.style.boxSizing = "border-box";
          candidate.style.display = "block";
          candidate.style.width = `${Math.max(bounds.width / scale / scaleX, 1)}px`;
          candidate.style.height = `${Math.max(bounds.height / scale, 1)}px`;
          candidate.style.fontSize = `${fittedFontSize}px`;
          candidate.style.fontFamily = "Vazirmatn, sans-serif";
          candidate.style.fontWeight = "400";
          candidate.style.fontStyle = "normal";
          candidate.style.color = colors.foreground;
          candidate.style.backgroundColor = colors.background;
          candidate.style.whiteSpace = "nowrap";
          candidate.style.textAlign = "left";
          candidate.style.overflow = "hidden";
          candidate.style.overflowWrap = "normal";
          candidate.style.lineHeight = "1.1";
          candidate.style.zIndex = "2";
          candidate.textContent = lineText;
        }
      }
    }

    return () => {
      for (const item of modified) {
        item.span.textContent = item.text;
        if (item.style === null) item.span.removeAttribute("style");
        else item.span.setAttribute("style", item.style);
        if (item.className === null) item.span.removeAttribute("class");
        else item.span.setAttribute("class", item.className);
        if (item.dir === null) item.span.removeAttribute("dir");
        else item.span.setAttribute("dir", item.dir);
        if (item.ariaLabel === null) item.span.removeAttribute("aria-label");
        else item.span.setAttribute("aria-label", item.ariaLabel);
      }
    };
  }, [pageSize.height, pageSize.width, pdfDarkMode, status, translatedBlocks]);

  const selectionPointRef = useRef({ x: 0, y: 0 });
  const selectionFrameRef = useRef<number | null>(null);

  function scheduleSelectionCommit() {
    if (selectionFrameRef.current !== null) cancelAnimationFrame(selectionFrameRef.current);
    selectionFrameRef.current = requestAnimationFrame(() => {
      selectionFrameRef.current = null;
      const point = selectionPointRef.current;
      commitSelection(point.x, point.y);
    });
  }

  function commitSelection(x: number, y: number) {
    const pageEl = pageRef.current;
    if (!pageEl) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      onSelectionRef.current(null);
      return;
    }
    const anchor = sel.anchorNode;
    if (
      !anchor ||
      (!textLayerRef.current?.contains(anchor) && !ocrLayerRef.current?.contains(anchor))
    ) {
      onSelectionRef.current(null);
      return;
    }
  const selectedText = sel.toString().replace(/\s+/g, " ").trim();
  const anchorElement = anchor instanceof Element ? anchor : anchor.parentElement;
  const translatedBlock = anchorElement?.closest<HTMLElement>(".translated-inline");
  const translatedText = translatedBlock?.getAttribute("aria-label")?.trim();
  const selectionMatchesTranslation = Boolean(
    translatedBlock &&
      selectedText.replace(/\s/gu, "") ===
        (translatedBlock.textContent ?? "").replace(/\s/gu, ""),
  );
  const text = selectionMatchesTranslation && translatedText ? translatedText : selectedText;
  if (!text) {
      onSelectionRef.current(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const pageBox = pageEl.getBoundingClientRect();
    const coordinateScale = pageBox.width / Math.max(pageSize.width, 1);
    const rects: OverlayRect[] = [...range.getClientRects()]
      .filter((rect) => rect.width > 1 && rect.height > 1)
      .map((rect) => ({
        left: (rect.left - pageBox.left) / coordinateScale,
        top: (rect.top - pageBox.top) / coordinateScale,
        width: rect.width / coordinateScale,
        height: rect.height / coordinateScale,
      }));
    onSelectionRef.current({
      text,
      mouseX: x,
      mouseY: y,
      rects,
    });
  }

  function handleMouseUp(event: MouseEvent<HTMLDivElement>) {
    selectionPointRef.current = { x: event.clientX, y: event.clientY };
    scheduleSelectionCommit();
  }

  function handlePointerEnd(event: PointerEvent<HTMLDivElement>) {
    selectionPointRef.current = { x: event.clientX, y: event.clientY };
    handlePointerUp(event);
    scheduleSelectionCommit();
  }

  useEffect(() => {
    const handleSelectionChange = () => {
      const selection = window.getSelection();
      const anchor = selection?.anchorNode;
      if (
        anchor &&
        (textLayerRef.current?.contains(anchor) || ocrLayerRef.current?.contains(anchor))
      ) {
        scheduleSelectionCommit();
      }
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      if (selectionFrameRef.current !== null) cancelAnimationFrame(selectionFrameRef.current);
    };
  }, []);

  const pinchRef = useRef<{ distance: number; zoom: number } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());

  function handleWheel(event: WheelEvent<HTMLDivElement>) {
    if (!event.ctrlKey) return;
    event.preventDefault();
    onZoomChange(zoom + (event.deltaY < 0 ? 0.1 : -0.1));
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    selectionPointRef.current = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 2) {
      const points = [...pointersRef.current.values()];
      pinchRef.current = {
        distance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
        zoom,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size !== 2 || !pinchRef.current) return;
    event.preventDefault();
    const points = [...pointersRef.current.values()];
    const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
    onZoomChange(pinchRef.current.zoom * (distance / pinchRef.current.distance));
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>) {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
  }

  return (
    <div
      ref={scrollerRef}
      dir="ltr"
      className={cn("relative min-h-0 flex-1 overflow-auto bg-bg-subtle", className)}
      style={{ touchAction: "pan-x pan-y", overscrollBehavior: "contain" }}
      onMouseUp={handleMouseUp}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onSelect={scheduleSelectionCommit}
    >
      <div className="flex min-h-full justify-start p-4 sm:p-6">
        <div
          className="relative mx-auto shrink-0"
          style={{
            width: pageSize.width * fitScale * zoom,
            height: pageSize.height * fitScale * zoom,
          }}
        >
          <div
            ref={pageRef}
            className={cn("pdf-page absolute left-0 top-0 bg-paper shadow-[var(--shadow-page)]", pdfDarkMode && "pdf-page-dark")}
            style={{
              width: pageSize.width,
              height: pageSize.height,
              transform: `scale(${fitScale * zoom})`,
              transformOrigin: "top left",
              ["--scale-round-x" as string]: "1px",
              ["--scale-round-y" as string]: "1px",
            }}
          >
          <canvas ref={canvasRef} className={cn("pdf-canvas block h-full w-full", pdfDarkMode && "pdf-canvas-dark")} />
          <div ref={textLayerRef} className="textLayer" />
          {ocrBlocks.length ? (
            <div
              ref={ocrLayerRef}
              aria-hidden={!translatedBlocks?.length}
              className="absolute inset-0 z-[2]"
            >
              {ocrBlocks.flatMap((block, blockIndex) =>
                (block.parts?.length ? block.parts : [{ text: block.text, rect: block.rect, fontSize: block.fontSize }]).map((line, lineIndex) => (
                  <span
                    key={`${block.paragraphSignature ?? blockIndex}-${lineIndex}`}
                    dir="auto"
                    className="absolute select-text text-transparent"
                    style={{
                      left: line.rect.left,
                      top: line.rect.top,
                      width: Math.max(line.rect.width, 1),
                      height: Math.max(line.rect.height, 1),
                      fontSize: line.fontSize ?? block.fontSize,
                      lineHeight: 1.15,
                      whiteSpace: "pre",
                      cursor: "text",
                    }}
                  >
                    {line.text}{" "}
                  </span>
                )),
              )}
            </div>
          ) : null}

{status === "loading" ? (
  <div className="absolute inset-0 z-10 flex items-center justify-center bg-paper/80 text-sm text-muted">
  Opening page…
  </div>
  ) : status === "empty" ? (
  <div className="absolute inset-0 z-10 flex items-center justify-center bg-paper p-6 text-center text-sm text-muted">
  Open a PDF to start reading
  </div>
  ) : null}
          {status === "error" ? (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-paper p-6 text-center text-sm text-muted">
              {error}
            </div>
          ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

