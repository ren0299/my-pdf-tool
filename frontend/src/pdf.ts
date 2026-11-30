import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

export async function openPdf(file: Blob): Promise<PDFDocumentLoadingTask> {
  return getDocument({ data: await file.arrayBuffer() });
}

export function pagesFromExpression(expression: string, count: number): number[] {
  const value = expression.trim().toLowerCase();
  if (value === "all") return Array.from({ length: count }, (_, index) => index + 1);
  if (!value) return [];
  const pages = new Set<number>();
  for (const item of value.split(",")) {
    const parts = item.trim().split("-").map(Number);
    if (parts.some((part) => !Number.isInteger(part)) || parts[0] < 1) continue;
    const start = parts[0];
    const end = parts.length === 1 ? start : parts[1];
    if (parts.length > 2 || end < start) continue;
    for (let page = start; page <= Math.min(end, count); page += 1) pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

export function formatPages(pages: number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  if (!sorted.length) return "";
  const ranges: string[] = [];
  let start = sorted[0];
  let previous = start;
  for (const page of sorted.slice(1)) {
    if (page === previous + 1) {
      previous = page;
      continue;
    }
    ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
    start = previous = page;
  }
  ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
  return ranges.join(",");
}

export async function drawPdfPage(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  rotation = 0,
  maxWidth = 240,
): Promise<{ scale: number }> {
  const page = await pdf.getPage(pageNumber);
  const pageRotation = ((page.rotate + rotation) % 360 + 360) % 360;
  const base = page.getViewport({ scale: 1, rotation: pageRotation });
  const scale = Math.min(1.8, maxWidth / base.width);
  const viewport = page.getViewport({ scale, rotation: pageRotation });
  const context = canvas.getContext("2d");
  if (!context) return { scale };
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  return { scale };
}

