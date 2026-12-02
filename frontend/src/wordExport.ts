import { AlignmentType, BorderStyle, Document, HeadingLevel, Paragraph, Packer, Table, TableCell, TableRow, TextRun, WidthType, type FileChild } from "docx";
import { Util, type PDFDocumentProxy } from "pdfjs-dist";

export type WordTextOverlay = { text: string; x: number; y: number; width?: number; fontSize: number; fontFamily?: string; color?: string; bold?: boolean; italic?: boolean };
export type WordExportPage = { pdf: PDFDocumentProxy; pageNumber: number; rotation: number; overlays?: WordTextOverlay[] };
export type WordLayoutMode = "layout" | "flow";
export type WordExportResult = { blob: Blob; pageCount: number; pagesWithoutText: number; characterCount: number };

type TextSpan = { text: string; x: number; y: number; width: number; size: number; font: string; bold: boolean; italic: boolean; color?: string };
type TextLine = { spans: TextSpan[]; y: number; x: number; size: number; text: string; gap: number };
type ExtractedPage = { lines: TextLine[]; width: number; height: number };

const cleanText = (text: string) => text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
const median = (values: number[], fallback: number) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : fallback;
};

function makeLines(spans: TextSpan[]): TextLine[] {
  const ordered = [...spans].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const span of ordered) {
    // PDF text runs that share a baseline usually have slightly different transforms.
    const line = lines.find((candidate) => Math.abs(candidate.y - span.y) <= Math.max(2.2, Math.min(candidate.size, span.size) * 0.38));
    if (line) line.spans.push(span);
    else lines.push({ spans: [span], y: span.y, x: span.x, size: span.size, text: "", gap: 0 });
  }
  for (const line of lines) {
    line.spans.sort((a, b) => a.x - b.x);
    line.x = line.spans[0]?.x ?? 0;
    line.size = median(line.spans.map((span) => span.size), 11);
    line.text = line.spans.reduce((text, span, index) => {
      const fragment = cleanText(span.text);
      if (!index) return fragment;
      const previous = line.spans[index - 1];
      const distance = span.x - (previous.x + previous.width);
      const needsSpace = distance > Math.max(1.5, Math.min(previous.size, span.size) * 0.19);
      return text + (needsSpace && !text.endsWith(" ") && !fragment.startsWith(" ") ? " " : "") + fragment;
    }, "");
  }
  lines.sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 1; i < lines.length; i += 1) lines[i].gap = lines[i].y - lines[i - 1].y;
  return lines;
}

function sameTypography(a: TextLine, b: TextLine) {
  const aBold = a.spans.filter((span) => span.bold).length > a.spans.length / 2;
  const bBold = b.spans.filter((span) => span.bold).length > b.spans.length / 2;
  const aFont = a.spans[0]?.font;
  const bFont = b.spans[0]?.font;
  return aBold === bBold && aFont === bFont && Math.abs(a.size - b.size) <= Math.max(1.5, Math.min(a.size, b.size) * 0.16);
}

function isHeading(line: TextLine, medianSize: number, gapBefore: number, mode: WordLayoutMode) {
  if (line.text.length > 120) return false;
  const bold = line.spans.some((span) => span.bold);
  const sizeSignal = line.size >= medianSize * 1.28;
  const whitespaceSignal = gapBefore > medianSize * 1.5;
  return sizeSignal || (mode === "layout" && bold && whitespaceSignal && line.text.length < 90);
}

function groupParagraphs(lines: TextLine[], medianSize: number, mode: WordLayoutMode): TextLine[][] {
  const groups: TextLine[][] = [];
  for (const line of lines) {
    const previousGroup = groups.at(-1);
    const previous = previousGroup?.at(-1);
    const heading = isHeading(line, medianSize, line.gap, mode);
    const previousHeading = previous ? isHeading(previous, medianSize, previous.gap, mode) : false;
    const lineHeight = medianSize * (mode === "flow" ? 2.05 : 1.72);
    const baselineClose = Boolean(previous && line.gap > 0 && line.gap <= lineHeight);
    const sameColumn = Boolean(previous && Math.abs(line.x - previous.x) <= Math.max(12, medianSize * 1.5));
    const compatibleFont = Boolean(previous && sameTypography(previous, line));
    const likelyNewParagraph = Boolean(previous && /[.!?。！？:：]$/.test(previous.text) && line.gap > medianSize * 1.2);
    const bulletStart = /^(?:[•●▪◦‣*-]|\d+[.)、])\s*/.test(line.text);
    if (previous && previousGroup && !heading && !previousHeading && baselineClose && sameColumn && compatibleFont && !likelyNewParagraph && !bulletStart) previousGroup.push(line);
    else groups.push([line]);
  }
  return groups;
}

function lineCells(line: TextLine, medianSize: number): TextSpan[][] {
  const cells: TextSpan[][] = [];
  for (const span of line.spans) {
    const current = cells.at(-1);
    const previous = current?.at(-1);
    const gap = previous ? span.x - (previous.x + previous.width) : 0;
    if (!current || gap > Math.max(20, medianSize * 2.4)) cells.push([span]);
    else current.push(span);
  }
  return cells;
}

function detectTables(lines: TextLine[], medianSize: number): { start: number; end: number; rows: TextSpan[][][] }[] {
  const candidates = lines.map((line) => ({ line, cells: lineCells(line, medianSize) })).filter(({ cells }) => cells.length >= 2);
  const tables: { start: number; end: number; rows: TextSpan[][][] }[] = [];
  let run: typeof candidates = [];
  const flush = () => {
    if (run.length >= 2) {
      const count = median(run.map(({ cells }) => cells.length), 2);
      const consistent = run.filter(({ cells }) => Math.abs(cells.length - count) <= 1);
      const starts = Array.from({ length: count }, (_, column) => median(consistent.map(({ cells }) => cells[Math.min(column, cells.length - 1)]?.[0]?.x || 0), 0));
      const aligned = consistent.filter(({ cells }) => cells.every((cell, column) => Math.abs((cell[0]?.x || 0) - starts[column]) < Math.max(24, medianSize * 2.2)));
      if (aligned.length >= 2) tables.push({ start: lines.indexOf(aligned[0].line), end: lines.indexOf(aligned.at(-1)!.line), rows: aligned.map(({ cells }) => cells) });
    }
    run = [];
  };
  for (const item of candidates) {
    const previous = run.at(-1)?.line;
    if (previous && (item.line.y - previous.y > medianSize * 2.35 || Math.abs(item.line.y - previous.y) < medianSize * 0.5)) flush();
    run.push(item);
  }
  flush();
  return tables;
}

function makeParagraphRuns(group: TextLine[], headingLevel?: (typeof HeadingLevel)[keyof typeof HeadingLevel]): TextRun[] {
  const runs: TextRun[] = [];
  group.forEach((line, lineIndex) => {
    if (lineIndex > 0) {
      const prior = group[lineIndex - 1];
      const priorLast = prior.spans.at(-1);
      const first = line.spans[0];
      const hyphenated = Boolean(priorLast && first && /-$/.test(priorLast.text) && /^[a-z]/.test(cleanText(first.text)));
      if (hyphenated && priorLast) priorLast.text = priorLast.text.replace(/-\s*$/, "");
      else runs.push(new TextRun({ text: " " }));
    }
    line.spans.forEach((span, index) => {
      if (index > 0) {
        const previous = line.spans[index - 1];
        const gap = span.x - (previous.x + previous.width);
        if (gap > Math.max(1.5, Math.min(previous.size, span.size) * 0.19)) runs.push(new TextRun({ text: " " }));
      }
      const styleBoost = headingLevel ? 1.12 : 1;
      runs.push(new TextRun({ text: cleanText(span.text), font: span.font, size: Math.max(10, Math.round(span.size * styleBoost * 2)), bold: span.bold || Boolean(headingLevel), italics: span.italic, color: span.color?.replace(/^#/, "") }));
    });
  });
  return runs;
}

function toWordParagraph(group: TextLine[], width: number, medianSize: number, mode: WordLayoutMode): Paragraph {
  const first = group[0];
  const lineGap = first.gap;
  const heading = isHeading(first, medianSize, lineGap, mode);
  const largest = heading && first.size >= medianSize * 1.75;
  const headingLevel = heading ? largest ? HeadingLevel.TITLE : first.size >= medianSize * 1.45 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2 : undefined;
  const text = group.map((line) => line.text).join(" ");
  const centerX = first.x + first.spans.reduce((sum, span) => sum + span.width, 0) / 2;
  const centered = mode === "layout" && centerX > width * 0.38 && centerX < width * 0.62 && text.length < 100;
  const indent = mode === "layout" && !heading ? Math.max(0, Math.round(first.x * 20)) : 0;
  const after = heading ? 100 : Math.round((mode === "flow" ? 180 : Math.max(100, Math.min(260, first.gap * 14))));
  return new Paragraph({
    children: makeParagraphRuns(group, headingLevel),
    ...(headingLevel ? { heading: headingLevel } : {}),
    alignment: centered ? AlignmentType.CENTER : AlignmentType.LEFT,
    indent: indent ? { left: indent } : undefined,
    spacing: { after },
  });
}

function tableFromRows(rows: TextSpan[][][], pageWidth: number): Table {
  const columns = Math.max(...rows.map((row) => row.length));
  const width = Math.max(1200, Math.round(pageWidth * 20));
  const columnWidth = Math.floor(width / columns);
  const borderless = { style: BorderStyle.NIL, size: 0, color: "FFFFFF" } as const;
  return new Table({
    width: { size: width, type: WidthType.DXA },
    columnWidths: Array.from({ length: columns }, () => columnWidth),
    rows: rows.map((row) => new TableRow({ children: Array.from({ length: columns }, (_, index) => {
      const cell = row[index] || [];
      const runs = cell.map((span, spanIndex) => [ ...(spanIndex ? [new TextRun({ text: " " })] : []), new TextRun({ text: cleanText(span.text), font: span.font, size: Math.max(10, Math.round(span.size * 2)), bold: span.bold, italics: span.italic }) ]).flat();
      return new TableCell({
        children: [new Paragraph({ children: runs.length ? runs : [new TextRun("")], spacing: { after: 30 } })],
        width: { size: columnWidth, type: WidthType.DXA },
        margins: { top: 30, bottom: 30, left: 60, right: 60 },
        borders: { top: borderless, bottom: borderless, left: borderless, right: borderless },
      });
    }) })),
    borders: { top: borderless, bottom: borderless, left: borderless, right: borderless, insideHorizontal: borderless, insideVertical: borderless },
  });
}

async function extractPage(input: WordExportPage, onProgress: () => void): Promise<ExtractedPage> {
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
  onProgress();
  return { lines: makeLines(spans), width: viewport.width, height: viewport.height };
}

export async function buildEditableWord(pages: WordExportPage[], mode: WordLayoutMode, onProgress: (done: number, total: number) => void): Promise<WordExportResult> {
  if (!pages.length) throw new Error("The workspace contains no pages to export.");
  let pagesWithoutText = 0;
  let characterCount = 0;
  const extracted: ExtractedPage[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    const page = await extractPage(pages[index], () => onProgress(index + 1, pages.length));
    if (!page.lines.length) pagesWithoutText += 1;
    characterCount += page.lines.reduce((sum, line) => sum + line.text.length, 0);
    extracted.push(page);
  }

  const medianSize = median(extracted.flatMap(({ lines }) => lines.map((line) => line.size)), 11);
  const sections: { properties: { page: { size: { width: number; height: number }; margin: { top: number; right: number; bottom: number; left: number } } }; children: FileChild[] }[] = [];
  for (const { lines, width, height } of extracted) {
    const children: FileChild[] = [];
    if (!lines.length) children.push(new Paragraph({ text: "" }));
    else {
      const tables = mode === "layout" ? detectTables(lines, medianSize) : [];
      const tableByStart = new Map(tables.map((table) => [table.start, table]));
      let lineIndex = 0;
      while (lineIndex < lines.length) {
        const table = tableByStart.get(lineIndex);
        if (table) {
          children.push(tableFromRows(table.rows, width));
          lineIndex = table.end + 1;
          continue;
        }
        const nextTable = tables.find((candidate) => candidate.start > lineIndex);
        const end = nextTable?.start ?? lines.length;
        const paragraphs = groupParagraphs(lines.slice(lineIndex, end), medianSize, mode);
        children.push(...paragraphs.map((group) => toWordParagraph(group, width, medianSize, mode)));
        lineIndex = end;
      }
    }
    sections.push({ properties: { page: { size: { width: Math.round(width * 20), height: Math.round(height * 20) }, margin: { top: 0, right: 0, bottom: 0, left: 0 } } }, children });
  }

  const document = new Document({ sections });
  return { blob: await Packer.toBlob(document), pageCount: pages.length, pagesWithoutText, characterCount };
}
