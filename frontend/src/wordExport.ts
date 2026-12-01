import { AlignmentType, Document, HeadingLevel, Paragraph, Packer, TextRun } from "docx";
import { Util, type PDFDocumentProxy } from "pdfjs-dist";

export type WordTextOverlay = { text: string; x: number; y: number; width?: number; fontSize: number; fontFamily?: string; color?: string; bold?: boolean; italic?: boolean };
export type WordExportPage = { pdf: PDFDocumentProxy; pageNumber: number; rotation: number; overlays?: WordTextOverlay[] };
export type WordLayoutMode = "layout" | "flow";
export type WordExportResult = { blob: Blob; pageCount: number; pagesWithoutText: number; characterCount: number };

type TextSpan = { text: string; x: number; y: number; width: number; size: number; font: string; bold: boolean; italic: boolean; color?: string };
type TextLine = { spans: TextSpan[]; y: number; x: number; size: number; text: string; gap: number };

function makeLines(spans: TextSpan[]): TextLine[] {
  const ordered = [...spans].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const span of ordered) {
    let line = lines.find((candidate) => Math.abs(candidate.y - span.y) <= Math.max(2, Math.min(candidate.size, span.size) * 0.42));
    if (!line) { line = { spans: [], y: span.y, x: span.x, size: span.size, text: "", gap: 0 }; lines.push(line); }
    line.spans.push(span);
  }
  for (const line of lines) {
    line.spans.sort((a, b) => a.x - b.x);
    line.x = line.spans[0]?.x ?? 0;
    line.size = line.spans.reduce((sum, span) => sum + span.size, 0) / Math.max(1, line.spans.length);
    line.text = line.spans.reduce((text, span, index) => {
      if (!index) return span.text;
      const previous = line.spans[index - 1];
      const needsSpace = span.x - (previous.x + previous.width) > Math.max(1.4, Math.min(previous.size, span.size) * 0.18);
      return text + (needsSpace && !text.endsWith(" ") && !span.text.startsWith(" ") ? " " : "") + span.text;
    }, "");
  }
  lines.sort((a, b) => a.y - b.y);
  for (let i = 1; i < lines.length; i += 1) lines[i].gap = lines[i].y - lines[i - 1].y;
  return lines;
}

export async function buildEditableWord(pages: WordExportPage[], mode: WordLayoutMode, onProgress: (done: number, total: number) => void): Promise<WordExportResult> {
  if (!pages.length) throw new Error("The workspace contains no pages to export.");
  const extracted: { lines: TextLine[]; width: number; height: number }[] = [];
  let pagesWithoutText = 0;
  let characterCount = 0;

  for (let index = 0; index < pages.length; index += 1) {
    const input = pages[index];
    const pdfPage = await input.pdf.getPage(input.pageNumber);
    const rotation = ((pdfPage.rotate + input.rotation) % 360 + 360) % 360;
    const viewport = pdfPage.getViewport({ scale: 1, rotation });
    const content = await pdfPage.getTextContent();
    const spans: TextSpan[] = [];
    for (const item of content.items) {
      if (!("str" in item) || !item.str.trim()) continue;
      const transform = Util.transform(viewport.transform, item.transform);
      const rawFont = content.styles[item.fontName]?.fontFamily || item.fontName || "Arial";
      const normalizedFont = /serif/i.test(rawFont) && !/sans/i.test(rawFont) ? "Times New Roman" : /mono|courier/i.test(rawFont) ? "Courier New" : "Arial";
      const fontIdentity = `${rawFont} ${item.fontName}`;
      spans.push({ text: item.str, x: transform[4], y: transform[5], width: item.width || 0, size: Math.max(5, item.height || Math.hypot(transform[2], transform[3]) || 11), font: normalizedFont, bold: /bold|black|heavy|demi/i.test(fontIdentity), italic: /italic|oblique/i.test(fontIdentity) });
    }
    for (const overlay of input.overlays || []) {
      if (!overlay.text.trim()) continue;
      spans.push({ text: overlay.text, x: overlay.x * viewport.width, y: overlay.y * viewport.height, width: (overlay.width || .36) * viewport.width, size: overlay.fontSize, font: overlay.fontFamily || "Arial", bold: Boolean(overlay.bold), italic: Boolean(overlay.italic), color: overlay.color });
    }
    const lines = makeLines(spans);
    if (!lines.length) pagesWithoutText += 1;
    characterCount += lines.reduce((count, line) => count + line.text.length, 0);
    extracted.push({ lines, width: viewport.width, height: viewport.height });
    onProgress(index + 1, pages.length);
  }

  const allSizes = extracted.flatMap(({ lines }) => lines.map((line) => line.size)).sort((a, b) => a - b);
  const medianSize = allSizes[Math.floor(allSizes.length / 2)] || 11;
  const sections: { properties: { page: { size: { width: number; height: number }; margin: { top: number; right: number; bottom: number; left: number } } }; children: Paragraph[] }[] = [];

  extracted.forEach(({ lines, width, height }) => {
    const children: Paragraph[] = [];
    if (!lines.length) {
      children.push(new Paragraph({ text: "" }));
      sections.push({ properties: { page: { size: { width: Math.round(width * 20), height: Math.round(height * 20) }, margin: { top: 0, right: 0, bottom: 0, left: 0 } } }, children });
      return;
    }
    let groupedLines: TextLine[][] = [];
    if (mode === "flow") {
      for (const line of lines) {
        const current = groupedLines[groupedLines.length - 1];
        if (current && line.gap < medianSize * 1.85) current.push(line);
        else groupedLines.push([line]);
      }
    } else groupedLines = lines.map((line) => [line]);

    groupedLines.forEach((group) => {
      const first = group[0];
      const isHeading1 = mode === "layout" && first.size >= medianSize * 1.65;
      const isHeading2 = mode === "layout" && !isHeading1 && first.size >= medianSize * 1.3;
      const runs: TextRun[] = [];
      group.forEach((line, lineIndex) => {
        if (lineIndex > 0) runs.push(new TextRun({ text: " " }));
        line.spans.forEach((span, spanIndex) => {
          if (spanIndex > 0) {
            const previous = line.spans[spanIndex - 1];
            if (span.x - (previous.x + previous.width) > Math.max(1.4, Math.min(previous.size, span.size) * 0.18)) runs.push(new TextRun({ text: " " }));
          }
          runs.push(new TextRun({ text: span.text, font: span.font, size: Math.max(10, Math.round(span.size * 2)), bold: span.bold || isHeading1 || isHeading2, italics: span.italic, color: span.color?.replace(/^#/, "") }));
        });
      });
      const centerX = first.x + first.spans.reduce((sum, span) => sum + span.width, 0) / 2;
      const alignment = mode === "layout" && centerX > width * 0.38 && centerX < width * 0.62 ? AlignmentType.CENTER : AlignmentType.LEFT;
      const heading = isHeading1 ? HeadingLevel.HEADING_1 : isHeading2 ? HeadingLevel.HEADING_2 : undefined;
      children.push(new Paragraph({
        children: runs.length ? runs : [new TextRun({ text: group.map((line) => line.text).join(" ") })],
        ...(heading ? { heading } : {}),
        alignment,
        indent: mode === "layout" && !heading ? { left: Math.max(0, Math.round(first.x * 20)) } : undefined,
        spacing: { after: mode === "layout" ? 100 : 160 },
      }));
    });
    sections.push({ properties: { page: { size: { width: Math.round(width * 20), height: Math.round(height * 20) }, margin: { top: 0, right: 0, bottom: 0, left: 0 } } }, children });
  });

  const document = new Document({ sections });
  return { blob: await Packer.toBlob(document), pageCount: pages.length, pagesWithoutText, characterCount };
}
