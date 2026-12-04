import { createContext, useContext, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Util, type PDFDocumentProxy } from "pdfjs-dist";
import { drawPdfPage, openPdf, pagesFromExpression } from "./pdf";
import { translate, translateFormat, translateServerError, type Language } from "./i18n";
import type { WordLayoutMode } from "./wordExport";

type Tool = "merge" | "replace" | "rotate" | "organize" | "editText" | "pdfToWord" | "batch";
type LocalWritable = { write(data: Blob): Promise<void>; close(): Promise<void>; abort?: () => Promise<void> };
type LocalFileHandle = { name: string; getFile(): Promise<File>; createWritable(): Promise<LocalWritable>; queryPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState>; requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState> };
type FilePickerWindow = Window & { showOpenFilePicker?: (options?: { types?: { description: string; accept: Record<string, string[]> }[]; multiple?: boolean }) => Promise<LocalFileHandle[]>; showSaveFilePicker?: (options?: { suggestedName?: string; types?: { description: string; accept: Record<string, string[]> }[] }) => Promise<LocalFileHandle> };
type SourcePdf = { id: string; file: File; pdf: PDFDocumentProxy; handle?: LocalFileHandle };
type EditorElement =
  | { id: string; type: "text"; x: number; y: number; width?: number; height?: number; text: string; fontSize: number; color: string; fontFamily?: string; bold?: boolean; italic?: boolean; originalText?: string; widgetName?: string; widgetRect?: [number, number, number, number]; centerVertically?: boolean; multiline?: boolean; gridLineHeight?: number; pageId?: string }
  | { id: string; type: "signature"; x: number; y: number; width: number; height: number; dataUrl: string }
  | { id: string; type: "checkbox"; pageId?: string; x: number; y: number; width: number; height: number; checked: boolean; color?: string; widgetName: string; widgetRect: [number, number, number, number]; onValueName?: string }
  | { id: string; type: "mark"; x: number; y: number; width: number; height: number; symbol: "check" | "cross"; color: string };
type ExistingTextBlock = Extract<EditorElement, { type: "text" }>;
type DetectedCheckbox = Extract<EditorElement, { type: "checkbox" }>;
type WorkspacePage = { id: string; sourceId: string; sourcePageIndex: number; rotation: number; elements: EditorElement[] };
type SavedTemplate = { id: string; name: string; pages: { fileName: string; sourcePageIndex: number; rotation: number }[] };
type HistoryEntry =
  | { kind: "pages"; before: WorkspacePage[]; after: WorkspacePage[] }
  | { kind: "file"; handle: LocalFileHandle; before: Blob; after: Blob; name: string; beforeDirty: boolean; afterDirty: boolean };
const LanguageContext = createContext<Language>("en");
const toolInfo: Record<Tool, { title: string; subtitle: string; icon: string }> = {
  merge: { title: "添加 / 合并文件", subtitle: "添加 PDF、Word 文档或图片到当前工作区。", icon: "＋" },
  replace: { title: "替换页面", subtitle: "用已导入 PDF 中的页面替换当前选中页面。", icon: "⇄" },
  rotate: { title: "旋转页面", subtitle: "直接调整选中页面或所有页面的方向。", icon: "⟳" },
  organize: { title: "删除 / 排序", subtitle: "删除页面，或拖动缩略图改变文档顺序。", icon: "▦" },
  editText: { title: "编辑文字", subtitle: "在当前页面添加并编辑文字框。", icon: "T" },
  pdfToWord: { title: "PDF 转 Word", subtitle: "将当前工作区的数字文本导出为可编辑 Word 文档。", icon: "W" },
  batch: { title: "批量与模板", subtitle: "将已保存的页面编排方案应用到当前文档。", icon: "▤" },
};
const uid = () => crypto.randomUUID();
const isPdf = (file: File) => file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
const importableFile = (file: File) => /\.(pdf|doc|docx|odt|rtf|png|jpe?g|webp|bmp|tiff?)$/i.test(file.name);

async function prepareSignatureImage(file: File, removeLightBackground: boolean): Promise<{ dataUrl: string; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
  const context = canvas.getContext("2d"); if (!context) { bitmap.close(); throw new Error("无法读取签名图片。"); }
  context.drawImage(bitmap, 0, 0); bitmap.close();
  if (removeLightBackground) {
    const image = context.getImageData(0, 0, canvas.width, canvas.height); const data = image.data;
    for (let index = 0; index < data.length; index += 4) {
      const red = data[index]; const green = data[index + 1]; const blue = data[index + 2];
      const light = Math.min(red, green, blue); const spread = Math.max(red, green, blue) - light;
      if (spread < 38 && light > 205) data[index + 3] = Math.round(data[index + 3] * Math.max(0, Math.min(1, (250 - light) / 45)));
    }
    context.putImageData(image, 0, 0);
  }
  return { dataUrl: canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height };
}

function drawMarkPath(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, symbol: "check" | "cross", color: string, scale: number) {
  ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = Math.max(1.5 * scale, Math.min(width, height) * .11); ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.beginPath();
  if (symbol === "check") { ctx.moveTo(x + width * .13, y + height * .53); ctx.lineTo(x + width * .4, y + height * .8); ctx.lineTo(x + width * .88, y + height * .16); }
  else { ctx.moveTo(x + width * .2, y + height * .2); ctx.lineTo(x + width * .8, y + height * .8); ctx.moveTo(x + width * .8, y + height * .2); ctx.lineTo(x + width * .2, y + height * .8); }
  ctx.stroke(); ctx.restore();
}

function PageTile({ source, page, index, totalPages, selected, onSelect, onRotate, onDelete, onMovePage, onDragStart, onDrop }: {
  source: SourcePdf; page: WorkspacePage; index: number; selected: boolean;
  onSelect: (event: MouseEvent) => void; onRotate: (amount: number) => void; onDelete: () => void;
  totalPages: number; onMovePage: (targetIndex: number) => void;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void; onDrop: (event: DragEvent<HTMLDivElement>) => void;
}) {
  const language = useContext(LanguageContext);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [editingPageNumber, setEditingPageNumber] = useState(false);
  const [pageNumberValue, setPageNumberValue] = useState(String(index + 1));
  const pageNumberInput = useRef<HTMLInputElement>(null);
  const cancelPageNumberEdit = useRef(false);
  useEffect(() => { if (!editingPageNumber) setPageNumberValue(String(index + 1)); }, [index, editingPageNumber]);
  useEffect(() => { if (editingPageNumber) { pageNumberInput.current?.focus(); pageNumberInput.current?.select(); } }, [editingPageNumber]);
  useEffect(() => {
    const node = canvas.current?.parentElement;
    if (!node || !("IntersectionObserver" in window)) { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } }, { rootMargin: "250px" });
    observer.observe(node); return () => observer.disconnect();
  }, []);
  useEffect(() => { if (visible && canvas.current) void drawPdfPage(source.pdf, page.sourcePageIndex + 1, canvas.current, page.rotation, 240).catch(() => undefined); }, [source.pdf, page.sourcePageIndex, page.rotation, visible]);
  return <div className={`page-tile workspace-page ${selected ? "page-tile-selected" : ""}`} draggable onDragStart={onDragStart} onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
    <div className="page-thumb-button" role="button" tabIndex={0} onClick={onSelect} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.currentTarget.click(); } }} aria-pressed={selected} title={translate(language, "按住 Shift 可连续选择页面")}>
      <span className="page-canvas-wrap"><canvas ref={canvas} /><span className="page-number-badge">{index + 1}</span></span>
      <span className="page-tile-footer"><span className="selection-dot">{selected ? "✓" : ""}</span>{editingPageNumber ? <input ref={pageNumberInput} className="page-number-input" type="number" min="1" max={totalPages} aria-label={translate(language, "跳转到页码")} value={pageNumberValue} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()} onChange={(event) => setPageNumberValue(event.target.value)} onBlur={() => { if (cancelPageNumberEdit.current) { cancelPageNumberEdit.current = false; setPageNumberValue(String(index + 1)); setEditingPageNumber(false); return; } const parsed = Number.parseInt(pageNumberValue, 10); if (Number.isFinite(parsed)) onMovePage(Math.max(0, Math.min(totalPages - 1, parsed - 1))); setEditingPageNumber(false); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelPageNumberEdit.current = true; setPageNumberValue(String(index + 1)); setEditingPageNumber(false); } }} /> : <button type="button" className="page-number-jump" title={translate(language, "点击重新排序到指定页码")} aria-label={translateFormat(language, "第 {page} 页，点击输入目标页码", { page: index + 1 })} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); cancelPageNumberEdit.current = false; setPageNumberValue(String(index + 1)); setEditingPageNumber(true); }}>{translateFormat(language, "第 {page} 页", { page: index + 1 })}</button>}{page.rotation !== 0 && <small>{page.rotation}°</small>}</span>
    </div>
    <div className="page-tile-actions"><button title={translate(language, "逆时针旋转 90°")} onClick={() => onRotate(-90)}>↶</button><button title={translate(language, "顺时针旋转 90°")} onClick={() => onRotate(90)}>↷</button><button title={translate(language, "删除页面")} onClick={onDelete}>×</button></div>
  </div>;
}

function detectGridLineHeight(canvas: HTMLCanvasElement | null, x: number, y: number, width: number, height: number, viewportWidth: number): number | undefined {
  if (!canvas?.width || !canvas.height || width <= 0 || height <= 0) return undefined;
  const left = Math.max(0, Math.floor(x * canvas.width)); const top = Math.max(0, Math.floor(y * canvas.height));
  const right = Math.min(canvas.width, Math.ceil((x + width) * canvas.width)); const bottom = Math.min(canvas.height, Math.ceil((y + height) * canvas.height));
  const sampleWidth = right - left; const sampleHeight = bottom - top;
  if (sampleWidth < 12 || sampleHeight < 12) return undefined;
  try {
    const pixels = canvas.getContext("2d")?.getImageData(left, top, sampleWidth, sampleHeight).data;
    if (!pixels) return undefined;
    const rows: number[] = [];
    for (let row = 1; row < sampleHeight - 1; row += 1) {
      let dark = 0;
      for (let col = Math.floor(sampleWidth * .06); col < sampleWidth * .94; col += 1) {
        const offset = (row * sampleWidth + col) * 4;
        if (pixels[offset + 3] > 100 && pixels[offset] < 185 && pixels[offset + 1] < 185 && pixels[offset + 2] < 185) dark += 1;
      }
      if (dark / (sampleWidth * .88) > .48) rows.push(row);
    }
    const centers: number[] = [];
    for (let index = 0; index < rows.length;) {
      let end = index;
      while (end + 1 < rows.length && rows[end + 1] - rows[end] <= 2) end += 1;
      centers.push((rows[index] + rows[end]) / 2); index = end + 1;
    }
    const spacings = centers.slice(1).map((value, index) => value - centers[index]).filter((value) => value >= 6 && value <= sampleHeight * .7).sort((a, b) => a - b);
    if (spacings.length < 2) return undefined;
    return spacings[Math.floor(spacings.length / 2)] / (canvas.width / viewportWidth);
  } catch { return undefined; }
}

function drawElements(ctx: CanvasRenderingContext2D, width: number, height: number, scale: number, elements: EditorElement[]) {
  ctx.clearRect(0, 0, width, height);
  const images: Promise<void>[] = [];
  for (const element of elements) {
    if (element.type === "text") {
      const x = element.x * width; const y = element.y * height; const maxWidth = (element.width || .36) * width; const boxHeight = (element.height || .2) * height;
      if (element.originalText !== undefined && !element.widgetName) { ctx.save(); ctx.fillStyle = "#ffffff"; ctx.fillRect(x, y, maxWidth, boxHeight); ctx.restore(); }
      ctx.fillStyle = element.color; ctx.font = `${element.italic ? "italic " : ""}${element.bold ? "bold " : ""}${element.fontSize * scale}px "${element.fontFamily || "Arial"}", sans-serif`;
      const gridAligned = Boolean(element.multiline && element.gridLineHeight); const lineHeight = (gridAligned ? element.gridLineHeight! : element.fontSize * 1.2) * scale; const inset = gridAligned ? 0 : Math.max(2, element.fontSize * scale * 0.16); const availableWidth = Math.max(1, maxWidth - inset * 2);
      const fontSize = element.fontSize * scale; const metrics = ctx.measureText("Mg");
      // Match the browser's textarea line box: center the font's full ascent/descent
      // metrics in each PDF grid row. Using only the glyph's actual ascent placed
      // text higher after blur, when the canvas replaced the live textarea.
      const fontAscent = metrics.fontBoundingBoxAscent || metrics.actualBoundingBoxAscent || fontSize * .8;
      const fontDescent = metrics.fontBoundingBoxDescent || metrics.actualBoundingBoxDescent || fontSize * .2;
      const baselineOffset = Math.max(0, (lineHeight - fontAscent - fontDescent) / 2) + fontAscent;
      ctx.textBaseline = gridAligned ? "alphabetic" : "top";
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, maxWidth, boxHeight); ctx.clip();
      const lines: string[] = [];
      for (const paragraph of element.text.replace(/\r\n?/g, "\n").split("\n")) {
        let line = "";
        for (const character of paragraph) {
          const next = line + character;
          if (line && ctx.measureText(next).width > availableWidth) { lines.push(line); line = character; }
          else line = next;
        }
        lines.push(line);
      }
      const visibleLines = lines.slice(0, Math.max(1, Math.floor((boxHeight - inset * 2) / lineHeight)));
      const textHeight = visibleLines.length * lineHeight;
      const firstY = element.centerVertically && !gridAligned ? y + Math.max(inset, (boxHeight - textHeight) / 2) : y + inset;
      visibleLines.forEach((line, row) => ctx.fillText(line, x + inset, firstY + row * lineHeight + (gridAligned ? baselineOffset : 0), availableWidth));
      ctx.restore();
    } else if (element.type === "signature") {
      const image = new Image();
      images.push(new Promise((resolve) => { image.onload = () => { const targetWidth = element.width * width; const targetHeight = element.height * height; ctx.drawImage(image, element.x * width, element.y * height, targetWidth, targetHeight); resolve(); }; image.onerror = () => resolve(); image.src = element.dataUrl; }));
    } else if (element.type === "mark") {
      drawMarkPath(ctx, element.x * width, element.y * height, element.width * width, element.height * height, element.symbol, element.color, scale);
    } else if (element.type === "checkbox") {
      const x = element.x * width; const y = element.y * height; const boxWidth = element.width * width; const boxHeight = element.height * height;
      ctx.save(); ctx.fillStyle = "#ffffff"; ctx.fillRect(x, y, boxWidth, boxHeight);
      ctx.strokeStyle = "#26364a"; ctx.lineWidth = Math.max(1, scale * .65); ctx.strokeRect(x + ctx.lineWidth / 2, y + ctx.lineWidth / 2, Math.max(0, boxWidth - ctx.lineWidth), Math.max(0, boxHeight - ctx.lineWidth)); ctx.restore();
      if (element.checked) drawMarkPath(ctx, x, y, boxWidth, boxHeight, "check", element.color || "#16834a", scale);
    }
  }
  return Promise.all(images);
}

function PagePreview({ source, page, placementMode, onPlace, focusMode, selectedElementId, editingTextId, onSelectElement, onSelectExisting, onEditText, onCommitText, onUpdateElement, onToggleCheckbox, markColor, zoom }: { source: SourcePdf; page: WorkspacePage; placementMode: "text" | "signature" | "check" | "cross" | null; onPlace: (point: { x: number; y: number }, pageId: string, pageAspect: number) => void; focusMode: boolean; selectedElementId: string; editingTextId: string; onSelectElement: (id: string, pageId: string) => void; onSelectExisting: (block: ExistingTextBlock) => void; onEditText: (id: string) => void; onCommitText: (id: string, text: string, pageId: string) => void; onUpdateElement: (id: string, values: Partial<EditorElement>, pageId: string) => void; onToggleCheckbox: (block: DetectedCheckbox, checked: boolean) => void; markColor: string; zoom: number }) {
  const language = useContext(LanguageContext);
  const baseCanvas = useRef<HTMLCanvasElement>(null); const overlayCanvas = useRef<HTMLCanvasElement>(null);
  const [loading, setLoading] = useState(true);
  const [nearViewport, setNearViewport] = useState(false);
  const [pageRenderScale, setPageRenderScale] = useState(1);
  const [cssPageScale, setCssPageScale] = useState(1);
  const stageRef = useRef<HTMLDivElement>(null);
  const [elementDraft, setElementDraft] = useState<{ id: string; x: number; y: number; width?: number; height?: number } | null>(null);
  const [detectedText, setDetectedText] = useState<ExistingTextBlock[]>([]);
  const [detectedCheckboxes, setDetectedCheckboxes] = useState<DetectedCheckbox[]>([]);
  useEffect(() => {
    const node = stageRef.current;
    if (!node || !("IntersectionObserver" in window)) { setNearViewport(true); return; }
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { setNearViewport(true); observer.disconnect(); } }, { rootMargin: "700px 0px" });
    observer.observe(node); return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let active = true; setLoading(true);
    const render = async () => {
      if (!nearViewport) return;
      const base = baseCanvas.current; const overlay = overlayCanvas.current; if (!base || !overlay) return;
      const { scale } = await drawPdfPage(source.pdf, page.sourcePageIndex + 1, base, page.rotation, 760);
      if (active) setPageRenderScale(scale);
      overlay.width = base.width; overlay.height = base.height;
      const ctx = overlay.getContext("2d"); if (ctx) await drawElements(ctx, overlay.width, overlay.height, scale, focusMode ? page.elements.filter((element) => element.type === "text" && element.originalText !== undefined) : page.elements);
      if (active) setLoading(false);
    };
    void render().catch(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [source.pdf, page.sourcePageIndex, page.rotation, page.elements, focusMode, nearViewport]);
  useEffect(() => {
    const canvas = baseCanvas.current;
    if (!canvas) return;
    const measure = () => {
      const pointWidth = canvas.width / pageRenderScale;
      const nextScale = pointWidth > 0 ? canvas.getBoundingClientRect().width / pointWidth : 1;
      if (Number.isFinite(nextScale) && nextScale > 0) setCssPageScale(nextScale);
    };
    measure();
    const observer = new ResizeObserver(measure); observer.observe(canvas);
    return () => observer.disconnect();
  }, [pageRenderScale, zoom, nearViewport]);
  useEffect(() => {
    let active = true;
    if (!focusMode || !nearViewport) { setDetectedText([]); setDetectedCheckboxes([]); return () => { active = false; }; }
    const detect = async () => {
      const pdfPage = await source.pdf.getPage(page.sourcePageIndex + 1);
      const rotation = ((pdfPage.rotate + page.rotation) % 360 + 360) % 360;
      const viewport = pdfPage.getViewport({ scale: 1, rotation });
      const content = await pdfPage.getTextContent();
      const blocks: ExistingTextBlock[] = [];
      const checkboxes: DetectedCheckbox[] = [];
      content.items.forEach((item, index) => {
        if (!("str" in item) || !item.str.trim()) return;
        const transform = Util.transform(viewport.transform, item.transform);
        const height = Math.max(4, item.height || Math.hypot(transform[2], transform[3]) || 10);
        const x = Math.max(0, transform[4]); const y = Math.max(0, transform[5] - height);
        const fontInfo = content.styles[item.fontName];
        const fontName = `${fontInfo?.fontFamily || ""} ${item.fontName || ""}`;
        const family = /serif/i.test(fontName) && !/sans/i.test(fontName) ? "Times New Roman" : /mono|courier/i.test(fontName) ? "Courier New" : "Arial";
        blocks.push({ id: `pdf-text-${page.id}-${index}`, pageId: page.id, type: "text", x: x / viewport.width, y: y / viewport.height, width: Math.max(.012, Math.min(1 - x / viewport.width, (item.width || height) / viewport.width)), height: Math.max(.008, Math.min(1 - y / viewport.height, height * 1.35 / viewport.height)), text: item.str, originalText: item.str, fontSize: Math.max(6, height), fontFamily: family, color: "#111111", bold: /bold|black|heavy|demi/i.test(fontName), italic: /italic|oblique/i.test(fontName), multiline: height > 40 || item.str.includes("\n") });
      });
      const annotations = await pdfPage.getAnnotations({ intent: "display" });
      annotations.forEach((annotation: { subtype?: string; fieldType?: string; fieldName?: string; fieldValue?: unknown; fieldFlags?: number; checkBox?: boolean; radioButton?: boolean; pushButton?: boolean; exportValue?: string; rect?: number[]; defaultAppearanceData?: { fontSize?: number; fontName?: string; fontColor?: number[] } }, index: number) => {
        if (annotation.subtype !== "Widget" || !annotation.rect) return;
        const first = viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1]);
        const second = viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3]);
        const left = Math.max(0, Math.min(first[0], second[0])); const top = Math.max(0, Math.min(first[1], second[1]));
        const width = Math.max(8, Math.abs(second[0] - first[0])); const height = Math.max(8, Math.abs(second[1] - first[1]));
        const name = annotation.fieldName || `field-${index}`;
        const value = typeof annotation.fieldValue === "string" ? annotation.fieldValue : "";
        if (annotation.fieldType === "Btn") {
          const flags = annotation.fieldFlags || 0;
          // PDF.js can omit `checkBox` for legitimate button widgets, so allow
          // only unclassified Btns that also have the small square geometry of
          // a checkbox. This prevents malformed large widgets from becoming a
          // page-sized click shield over the text hitboxes.
          const isCheckbox = (annotation.checkBox === true || annotation.checkBox == null) && annotation.radioButton !== true && annotation.pushButton !== true && !(flags & (32768 | 65536));
          const normalizedWidth = width / viewport.width; const normalizedHeight = height / viewport.height; const aspect = normalizedWidth / normalizedHeight;
          const compactSquareWidget = width <= 24 && height <= 24 && normalizedWidth <= .04 && normalizedHeight <= .04 && aspect >= .65 && aspect <= 1.55;
          if (isCheckbox && compactSquareWidget) {
            const rect = annotation.rect as [number, number, number, number];
            const onValueName = annotation.exportValue;
            const rectKey = rect.map((coordinate) => Number(coordinate).toFixed(2)).join("-");
            const widgetChecked = onValueName ? value === onValueName : Boolean(value && value !== "Off");
            checkboxes.push({ id: `pdf-checkbox-${page.id}-${name}-${rectKey}`, type: "checkbox", pageId: page.id, x: left / viewport.width, y: top / viewport.height, width: normalizedWidth, height: normalizedHeight, checked: widgetChecked, widgetName: name, widgetRect: rect, onValueName });
          }
          return;
        }
        if (!["Tx", "Ch"].includes(annotation.fieldType || "")) return;
        const appearance = annotation.defaultAppearanceData;
        const colorValues = appearance?.fontColor;
        const widgetColor = colorValues?.length === 3 ? `#${colorValues.map((channel) => Math.round(Math.max(0, Math.min(255, channel <= 1 ? channel * 255 : channel))).toString(16).padStart(2, "0")).join("")}` : "#111111";
        const widgetFont = appearance?.fontName || "";
        const widgetFamily = /times|serif/i.test(widgetFont) ? "Times New Roman" : /courier|mono/i.test(widgetFont) ? "Courier New" : "Arial";
        const multiline = Boolean((annotation.fieldFlags || 0) & 4096) || height > 40;
        const detectedGridStep = multiline ? detectGridLineHeight(baseCanvas.current, left / viewport.width, top / viewport.height, width / viewport.width, height / viewport.height, viewport.width) : undefined;
        const gridLineHeight = multiline ? detectedGridStep || height / Math.max(2, Math.round(height / 18)) : undefined;
        blocks.push({ id: `pdf-widget-${page.id}-${name}`, pageId: page.id, type: "text", x: left / viewport.width, y: top / viewport.height, width: width / viewport.width, height: height / viewport.height, text: value, originalText: value, fontSize: appearance?.fontSize || Math.max(8, Math.min(18, height * .58)), fontFamily: widgetFont ? widgetFamily : (multiline ? "monospace" : widgetFamily), color: widgetColor, centerVertically: !multiline, multiline, gridLineHeight, widgetName: name, widgetRect: annotation.rect as [number, number, number, number] });
      });
      if (active) { setDetectedText(blocks); setDetectedCheckboxes(checkboxes); }
    };
    void detect().catch(() => { if (active) { setDetectedText([]); setDetectedCheckboxes([]); } });
    return () => { active = false; };
  }, [source.id, source.pdf, page.id, page.sourcePageIndex, page.rotation, focusMode, nearViewport, pageRenderScale]);
  const place = (event: MouseEvent<HTMLDivElement>) => {
    if (!placementMode) return; const rect = baseCanvas.current?.getBoundingClientRect() || event.currentTarget.getBoundingClientRect();
    onPlace({ x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) }, page.id, rect.width / rect.height);
  };
  const bounds = baseCanvas.current?.getBoundingClientRect();
  const beginMove = (event: ReactPointerEvent<HTMLDivElement>, element: Extract<EditorElement, { type: "text" | "signature" | "mark" }>) => {
    if (editingTextId === element.id) return; event.preventDefault(); event.stopPropagation(); onSelectElement(element.id, page.id);
    const rect = baseCanvas.current?.getBoundingClientRect(); if (!rect) return; const startX = event.clientX; const startY = event.clientY; const x = element.x; const y = element.y;
    event.currentTarget.setPointerCapture(event.pointerId);
    let point = { x, y }; setElementDraft({ id: element.id, ...point });
    const move = (next: globalThis.PointerEvent) => { point = { x: Math.max(0, Math.min(1 - (element.width || .36), x + (next.clientX - startX) / rect.width)), y: Math.max(0, Math.min(1 - (element.height || .2), y + (next.clientY - startY) / rect.height)) }; setElementDraft({ id: element.id, ...point }); };
    const end = () => { window.removeEventListener("pointermove", move); onUpdateElement(element.id, point, page.id); setElementDraft(null); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end, { once: true });
  };
  const beginResize = (event: ReactPointerEvent<HTMLButtonElement>, element: Extract<EditorElement, { type: "text" | "signature" | "mark" }>) => {
    event.preventDefault(); event.stopPropagation(); const rect = baseCanvas.current?.getBoundingClientRect(); if (!rect) return;
    const startW = element.width || .36; const startH = element.height || .2; const sx = event.clientX; const sy = event.clientY;
    let size = { width: startW, height: startH }; setElementDraft({ id: element.id, x: element.x, y: element.y, ...size });
    const move = (next: globalThis.PointerEvent) => { size = { width: Math.max(.025, Math.min(1 - element.x, startW + (next.clientX - sx) / rect.width)), height: Math.max(.02, Math.min(1 - element.y, startH + (next.clientY - sy) / rect.height)) }; setElementDraft({ id: element.id, x: element.x, y: element.y, ...size }); };
    const end = () => { window.removeEventListener("pointermove", move); onUpdateElement(element.id, size, page.id); setElementDraft(null); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end, { once: true });
  };
  return <div ref={stageRef} className={`page-preview-stage ${placementMode ? "placement-active" : ""}`} onClick={place} style={{ "--page-zoom": zoom / 100 } as React.CSSProperties}>
    <canvas ref={baseCanvas} className="page-preview-base" /><canvas ref={overlayCanvas} className="page-preview-overlay" />
    {focusMode && bounds && page.elements.filter((element): element is ExistingTextBlock => element.type === "text").map((element) => { const draft = elementDraft?.id === element.id ? elementDraft : element; const isOriginal = element.originalText !== undefined; const gridRowHeight = `${(element.gridLineHeight || element.fontSize * 1.4) * cssPageScale}px`; return <div key={element.id} className={`text-box-overlay ${isOriginal ? "pdf-original-text" : ""} ${selectedElementId === element.id ? "text-box-selected" : ""}`} style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${(draft.width || element.width || .36) * 100}%`, height: `${(draft.height || element.height || .2) * 100}%`, padding: element.widgetName ? 0 : undefined, fontFamily: element.fontFamily || "Arial", fontSize: `${element.fontSize * cssPageScale}px`, color: isOriginal && editingTextId !== element.id ? "transparent" : element.color, fontWeight: element.bold ? 700 : 400, fontStyle: element.italic ? "italic" : "normal", "--grid-row-height": gridRowHeight } as React.CSSProperties} onPointerDown={(event) => { if (!isOriginal) beginMove(event, element); else event.stopPropagation(); }} onClick={(event) => { event.stopPropagation(); onSelectElement(element.id, page.id); if (isOriginal) onEditText(element.id); }} onDoubleClick={(event) => { event.stopPropagation(); onEditText(element.id); }}>
      {editingTextId === element.id ? <textarea className={element.multiline ? "multiline-grid-editor" : ""} autoFocus rows={element.multiline ? 4 : 1} aria-multiline={Boolean(element.multiline)} defaultValue={element.text} onPointerDown={(event) => event.stopPropagation()} onBlur={(event) => onCommitText(element.id, event.currentTarget.value, page.id)} onKeyDown={(event) => { if (event.key === "Escape") event.currentTarget.blur(); }} /> : <span>{element.text}</span>}
      {!isOriginal && selectedElementId === element.id && <button className="text-box-resize" title={translate(language, "调整文字框大小")} onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); const rect = baseCanvas.current?.getBoundingClientRect(); if (!rect) return; const startW = element.width || .36; const startH = element.height || .2; const sx = event.clientX; const sy = event.clientY; let size = { width: startW, height: startH }; setElementDraft({ id: element.id, x: element.x, y: element.y, ...size }); const move = (e: globalThis.PointerEvent) => { size = { width: Math.max(.08, Math.min(1 - element.x, startW + (e.clientX - sx) / rect.width)), height: Math.max(.05, Math.min(1 - element.y, startH + (e.clientY - sy) / rect.height)) }; setElementDraft({ id: element.id, x: element.x, y: element.y, ...size }); }; const end = () => { window.removeEventListener("pointermove", move); onUpdateElement(element.id, size, page.id); setElementDraft(null); }; window.addEventListener("pointermove", move); window.addEventListener("pointerup", end, { once: true }); }}>◢</button>}
    </div>; })}
    {focusMode && bounds && page.elements.filter((element): element is Extract<EditorElement, { type: "signature" }> => element.type === "signature").map((element) => { const draft = elementDraft?.id === element.id ? elementDraft : element; return <div key={element.id} className={`signature-stamp-overlay ${selectedElementId === element.id ? "signature-stamp-selected" : ""}`} style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${(draft.width || element.width) * 100}%`, height: `${(draft.height || element.height) * 100}%` }} onPointerDown={(event) => beginMove(event, element)} onClick={(event) => { event.stopPropagation(); onSelectElement(element.id, page.id); }}><img src={element.dataUrl} alt={translate(language, "签名图片")}/>{selectedElementId === element.id && <button className="stamp-resize-handle" type="button" title={translate(language, "调整签名大小")} onPointerDown={(event) => beginResize(event, element)}>◢</button>}</div>; })}
    {focusMode && bounds && page.elements.filter((element): element is Extract<EditorElement, { type: "mark" }> => element.type === "mark").map((element) => { const draft = elementDraft?.id === element.id ? elementDraft : element; return <div key={element.id} className={`mark-overlay ${selectedElementId === element.id ? "mark-overlay-selected" : ""}`} style={{ left: `${draft.x * 100}%`, top: `${draft.y * 100}%`, width: `${(draft.width || element.width) * 100}%`, height: `${(draft.height || element.height) * 100}%` }} onPointerDown={(event) => beginMove(event, element)} onClick={(event) => { event.stopPropagation(); onSelectElement(element.id, page.id); }}><svg viewBox="0 0 100 100" aria-label={element.symbol === "check" ? "Checkmark" : "Cross"}><path d={element.symbol === "check" ? "M 12 52 L 39 80 L 88 16" : "M 20 20 L 80 80 M 80 20 L 20 80"} fill="none" stroke={element.color} strokeWidth="11" strokeLinecap="round" strokeLinejoin="round"/></svg>{selectedElementId === element.id && <button className="stamp-resize-handle" type="button" title={translate(language, "调整标记大小")} onPointerDown={(event) => beginResize(event, element)}>◢</button>}</div>; })}
    {focusMode && bounds && detectedCheckboxes.map((block) => { const edited = page.elements.find((element): element is DetectedCheckbox => element.type === "checkbox" && element.id === block.id); const checked = edited?.checked ?? block.checked; const color = edited?.color || markColor; return <button key={block.id} type="button" className="native-checkbox-overlay" style={{ left: `${block.x * 100}%`, top: `${block.y * 100}%`, "--native-checkbox-width": `${block.width * bounds.width}px`, "--native-checkbox-height": `${block.height * bounds.height}px`, "--native-checkbox-color": color } as React.CSSProperties} aria-label={translate(language, checked ? "取消勾选复选框" : "勾选复选框")} aria-pressed={checked} onClick={(event) => { event.stopPropagation(); onToggleCheckbox(block, !checked); }}>{checked && <svg viewBox="0 0 100 100" aria-hidden="true"><path d="M 13 52 L 39 78 L 88 17"/></svg>}</button>; })}
     {focusMode && bounds && detectedText.filter((block) => !page.elements.some((element) => element.id === block.id)).map((block) => { const gridRowHeight = `${(block.gridLineHeight || block.fontSize * 1.4) * cssPageScale}px`; return <div key={block.id} className={`pdf-text-hitbox ${selectedElementId === block.id ? "pdf-text-hitbox-selected" : ""}`} style={{ left: `${block.x * 100}%`, top: `${block.y * 100}%`, width: `${block.width! * 100}%`, height: `${block.height! * 100}%`, fontFamily: block.fontFamily || "Arial", fontSize: `${block.fontSize * cssPageScale}px`, color: block.color, fontWeight: block.bold ? 700 : 400, fontStyle: block.italic ? "italic" : "normal", "--grid-row-height": gridRowHeight } as React.CSSProperties} onClick={(event) => { event.stopPropagation(); onSelectExisting(block); onEditText(block.id); }}>
       {editingTextId === block.id && <textarea className={block.multiline ? "multiline-grid-editor" : ""} autoFocus rows={block.multiline ? 4 : 1} aria-multiline={Boolean(block.multiline)} defaultValue={block.text} style={{ fontFamily: block.fontFamily || "Arial", fontSize: "inherit", color: block.color, fontWeight: block.bold ? 700 : 400, fontStyle: block.italic ? "italic" : "normal" }} onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()} onBlur={(event) => onCommitText(block.id, event.currentTarget.value, page.id)} onKeyDown={(event) => { if (event.key === "Escape") { event.currentTarget.value = block.text; event.currentTarget.blur(); } }} />}
     </div>; })}
    {loading && <span className="preview-loading">···</span>}
     {placementMode && <span className="placement-hint">{translate(language, placementMode === "text" ? "点击页面放置文字" : placementMode === "signature" ? "点击页面放置签名" : "点击页面放置勾号")}</span>}
  </div>;
}

function SignaturePad({ color, onChange }: { color: string; onChange: (data: string) => void }) {
  const language = useContext(LanguageContext);
  const canvasRef = useRef<HTMLCanvasElement>(null); const strokes = useRef<{ color: string; points: { x: number; y: number }[] }[]>([]);
  const redraw = () => {
    const canvas = canvasRef.current; const ctx = canvas?.getContext("2d"); if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const stroke of strokes.current) { if (!stroke.points.length) continue; ctx.beginPath(); ctx.strokeStyle = stroke.color; ctx.lineWidth = Math.max(2, canvas.width * 0.005); ctx.lineCap = "round"; ctx.lineJoin = "round"; stroke.points.forEach((point, index) => { const x = point.x * canvas.width; const y = point.y * canvas.height; if (!index) ctx.moveTo(x, y); else ctx.lineTo(x, y); }); ctx.stroke(); }
  };
  useEffect(() => { const canvas = canvasRef.current; if (!canvas) return; const resize = () => { const rect = canvas.getBoundingClientRect(); const ratio = Math.max(1, window.devicePixelRatio || 1); canvas.width = Math.round(rect.width * ratio); canvas.height = Math.round(rect.height * ratio); redraw(); }; resize(); const observer = new ResizeObserver(resize); observer.observe(canvas); return () => observer.disconnect(); }, []);
  const point = (event: ReactPointerEvent<HTMLCanvasElement>) => { const rect = event.currentTarget.getBoundingClientRect(); return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height }; };
  const start = (event: ReactPointerEvent<HTMLCanvasElement>) => { event.currentTarget.setPointerCapture(event.pointerId); strokes.current.push({ color, points: [point(event)] }); redraw(); };
  const move = (event: ReactPointerEvent<HTMLCanvasElement>) => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) return; strokes.current.at(-1)?.points.push(point(event)); redraw(); };
  const finish = () => { const canvas = canvasRef.current; if (canvas && strokes.current.length) onChange(canvas.toDataURL("image/png")); };
  const clear = () => { strokes.current = []; redraw(); onChange(""); };
  const undo = () => { strokes.current = strokes.current.slice(0, -1); redraw(); const canvas = canvasRef.current; onChange(canvas && strokes.current.length ? canvas.toDataURL("image/png") : ""); };
  return <div className="signature-pad"><canvas ref={canvasRef} onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} /><div className="signature-pad-actions"><button className="button button-outline button-small" disabled={!strokes.current.length} onClick={undo}>↶ {translate(language, "撤销笔画")}</button><button className="button button-outline button-small" disabled={!strokes.current.length} onClick={clear}>{translate(language, "清除签名")}</button></div></div>;
}

async function responseError(response: Response, language: Language) {
  try { const body = await response.json() as { detail?: string }; return body.detail ? translateServerError(language, body.detail) : `HTTP ${response.status}`; }
  catch { return `HTTP ${response.status}`; }
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob); const link = document.createElement("a"); link.href = url; link.download = name; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export default function App() {
  const [language, setLanguage] = useState<Language>(() => localStorage.getItem("pdf-workbench-language") === "zh" ? "zh" : "en");
  const [tool, setTool] = useState<Tool>("merge");
  const [focusMode, setFocusMode] = useState(false);
  const [showPages, setShowPages] = useState(false);
  const [selectedElementId, setSelectedElementId] = useState("");
  const [selectedExisting, setSelectedExisting] = useState<ExistingTextBlock | null>(null);
  const [editingTextId, setEditingTextId] = useState("");
  const [zoom, setZoom] = useState(100);
  const [fontFamily, setFontFamily] = useState("Arial");
  const [bold, setBold] = useState(false);
  const [italic, setItalic] = useState(false);
  const [wordLayoutMode, setWordLayoutMode] = useState<WordLayoutMode>("layout");
  const [formExportMode, setFormExportMode] = useState<"preserve" | "flatten">("preserve");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [sources, setSources] = useState<SourcePdf[]>([]);
  const [pages, setPages] = useState<WorkspacePage[]>([]);
  const pagesRef = useRef(pages); pagesRef.current = pages;
  const [selected, setSelected] = useState<string[]>([]);
  const [activePageId, setActivePageId] = useState("");
  const [placementMode, setPlacementMode] = useState<"text" | "signature" | "check" | "cross" | null>(null);
  const [textValue, setTextValue] = useState("");
  const [textSize, setTextSize] = useState(14);
  const [textSizeInput, setTextSizeInput] = useState("14");
  const [textColor, setTextColor] = useState("#172235");
  const [markColor, setMarkColor] = useState("#16834a");
  const [signatureColor, setSignatureColor] = useState("#163f75");
  const [signatureData, setSignatureData] = useState("");
  const [signatureImageFile, setSignatureImageFile] = useState<File | null>(null);
  const [signatureImageData, setSignatureImageData] = useState("");
  const [signatureImageSize, setSignatureImageSize] = useState({ width: 800, height: 300 });
  const [removeLightImageBackground, setRemoveLightImageBackground] = useState(true);
  const [insertPosition, setInsertPosition] = useState("end");
  const [replacementSource, setReplacementSource] = useState("");
  const [replacementPages, setReplacementPages] = useState("all");
  const [templates, setTemplates] = useState<SavedTemplate[]>(() => { try { return JSON.parse(localStorage.getItem("pdf-workbench-workspace-templates") || "[]") as SavedTemplate[]; } catch { return []; } });
  const [past, setPast] = useState<HistoryEntry[]>([]); const pastRef = useRef(past); pastRef.current = past;
  const [future, setFuture] = useState<HistoryEntry[]>([]); const futureRef = useRef(future); futureRef.current = future;
  const [dirty, setDirty] = useState(false); const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const [baseline, setBaseline] = useState(""); const baselineRef = useRef(baseline); baselineRef.current = baseline;
  const [busy, setBusy] = useState(false); const [status, setStatus] = useState(""); const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const originalInput = useRef<HTMLInputElement>(null);
  const replacementInput = useRef<HTMLInputElement>(null);
  const signatureImageInput = useRef<HTMLInputElement>(null);
  const previewColumn = useRef<HTMLDivElement>(null);
  useEffect(() => { localStorage.setItem("pdf-workbench-language", language); document.documentElement.lang = language === "en" ? "en" : "zh-CN"; }, [language]);
  useEffect(() => {
    let active = true;
    if (!signatureImageFile) { setSignatureImageData(""); return () => { active = false; }; }
    void prepareSignatureImage(signatureImageFile, removeLightImageBackground).then((image) => { if (active) { setSignatureImageData(image.dataUrl); setSignatureImageSize({ width: image.width, height: image.height }); setSignatureData(""); setPlacementMode("signature"); setError(""); } }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : t("签名图片处理失败。")); });
    return () => { active = false; };
  }, [signatureImageFile, removeLightImageBackground]);
  useEffect(() => { if (!sidebarOpen) return; const close = (event: KeyboardEvent) => { if (event.key === "Escape") setSidebarOpen(false); }; window.addEventListener("keydown", close); return () => window.removeEventListener("keydown", close); }, [sidebarOpen]);
  useEffect(() => { if (!clearDialogOpen || busy) return; const close = (event: KeyboardEvent) => { if (event.key === "Escape") setClearDialogOpen(false); }; window.addEventListener("keydown", close); return () => window.removeEventListener("keydown", close); }, [clearDialogOpen, busy]);
  const t = (text: string) => translate(language, text);
  const currentTool = { ...toolInfo[tool], title: t(toolInfo[tool].title), subtitle: t(toolInfo[tool].subtitle) };
  const sourceById = useMemo(() => new Map(sources.map((source) => [source.id, source])), [sources]);
  const activePage = pages.find((page) => page.id === activePageId) || pages[0] || null;
  const activeSource = activePage ? sourceById.get(activePage.sourceId) || null : null;
  useEffect(() => { if (activePage && activePage.id !== activePageId) setActivePageId(activePage.id); }, [activePage, activePageId]);
  useEffect(() => { if (activePageId && window.innerWidth <= 850) previewColumn.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }, [activePageId]);

  const setPagesAndDirty = (next: WorkspacePage[], record = true) => {
    const before = pagesRef.current;
    if (record) { const stack = [...pastRef.current, { kind: "pages" as const, before, after: next }]; pastRef.current = stack; setPast(stack); futureRef.current = []; setFuture([]); }
    pagesRef.current = next; setPages(next); setSelected((current) => current.filter((id) => next.some((page) => page.id === id)));
    const nextDirty = JSON.stringify(next) !== baselineRef.current; dirtyRef.current = nextDirty; setDirty(nextDirty); setError("");
  };

  const addFiles = async (incoming: File[], handle?: LocalFileHandle) => {
    const files = incoming.filter(importableFile);
    if (!files.length) { setError(t("支持 PDF、Word 和常见图片格式。")); return; }
    setBusy(true); setError(""); setStatus(t("正在读取 PDF 页面并添加到工作区…"));
    try {
      const added: SourcePdf[] = [];
      for (let index = 0; index < files.length; index += 1) {
        const original = files[index];
        let file = original;
        if (!isPdf(original)) {
          setStatus(translateFormat(language, "正在转换文件 {name}…", { name: original.name }));
          const form = new FormData(); form.append("file", original, original.name);
          const response = await fetch("/api/import/convert", { method: "POST", body: form });
          if (!response.ok) throw new Error(await responseError(response, language));
          const stem = original.name.replace(/\.[^.]+$/, "");
          file = new File([await response.blob()], `${stem}.pdf`, { type: "application/pdf" });
        }
        const task = await openPdf(file); const pdf = await task.promise;
        added.push({ id: uid(), file, pdf, ...(handle && isPdf(original) && files.length === 1 ? { handle } : {}) });
      }
      setSources((current) => [...current, ...added]);
      if (!replacementSource && added[0]) setReplacementSource(added[0].id);
      const incomingPages = added.flatMap((source) => Array.from({ length: source.pdf.numPages }, (_, sourcePageIndex) => ({ id: uid(), sourceId: source.id, sourcePageIndex, rotation: 0, elements: [] as EditorElement[] })));
      const current = pagesRef.current;
      const isFirstWorkspaceLoad = current.length === 0 && !dirtyRef.current && baselineRef.current === "" && pastRef.current.length === 0;
      let at = current.length;
      if (insertPosition === "start") at = 0;
      else if (insertPosition === "selection" && selected.length) at = Math.max(...selected.map((id) => current.findIndex((page) => page.id === id))) + 1;
      const next = [...current.slice(0, at), ...incomingPages, ...current.slice(at)];
      setPagesAndDirty(next, !isFirstWorkspaceLoad);
      if (isFirstWorkspaceLoad) { baselineRef.current = JSON.stringify(next); setBaseline(baselineRef.current); dirtyRef.current = false; setDirty(false); }
      setSelected(incomingPages.map((page) => page.id)); if (incomingPages[0]) setActivePageId(incomingPages[0].id);
      setStatus(translateFormat(language, "已导入 {files} 个文件，共 {pages} 页。", { files: files.length, pages: incomingPages.length }));
    } catch (reason) { const message = reason instanceof Error ? translateServerError(language, reason.message) : t("无法读取这个 PDF"); setError(message); setStatus(t("处理失败")); }
    finally { setBusy(false); }
  };

  const addReplacementSource = async (file: File) => {
    if (!isPdf(file)) { setError(t("请选择 PDF 文件。")); return; }
    const existing = sources.find((source) => source.file.name === file.name && source.file.size === file.size && source.file.lastModified === file.lastModified);
    if (existing) { setReplacementSource(existing.id); return; }
    setBusy(true); setError(""); setStatus(t("正在读取替换来源 PDF…"));
    try { const task = await openPdf(file); const pdf = await task.promise; const source = { id: uid(), file, pdf }; setSources((current) => [...current, source]); setReplacementSource(source.id); setStatus(translateFormat(language, "已加载替换来源 {name}，未将其页面追加到工作区。", { name: file.name })); }
    catch (reason) { const message = reason instanceof Error ? translateServerError(language, reason.message) : t("无法读取这个 PDF"); setError(message); setStatus(t("处理失败")); }
    finally { setBusy(false); }
  };

  const openOriginal = async () => {
    const picker = (window as FilePickerWindow).showOpenFilePicker; if (!picker) { originalInput.current?.click(); return; }
    try { const [handle] = await picker({ types: [{ description: "PDF document", accept: { "application/pdf": [".pdf"] } }], multiple: false }); const file = await handle.getFile(); await addFiles([file], handle); }
    catch (reason) { if (!(reason instanceof DOMException && reason.name === "AbortError")) setError(reason instanceof Error ? reason.message : t("无法打开所选文件。")); }
  };
  const pickAddFiles = () => fileInput.current?.click();
  const onInputChange = (event: ChangeEvent<HTMLInputElement>) => { if (event.target.files) void addFiles(Array.from(event.target.files)); event.target.value = ""; };
  const onReplacementInputChange = (event: ChangeEvent<HTMLInputElement>) => { const file = event.target.files?.[0]; if (file) void addReplacementSource(file); event.target.value = ""; };
  const onRootDrop = (event: DragEvent<HTMLDivElement>) => { event.preventDefault(); if (event.dataTransfer.files.length) void addFiles(Array.from(event.dataTransfer.files)); };

  const rotatePages = (ids: string[], degrees: number) => setPagesAndDirty(pagesRef.current.map((page) => ids.includes(page.id) ? { ...page, rotation: ((page.rotation + degrees) % 360 + 360) % 360 } : page));
  const deletePages = (ids: string[]) => { if (!ids.length) return; setPagesAndDirty(pagesRef.current.filter((page) => !ids.includes(page.id))); setSelected([]); };
  const rangeAnchor = useRef<number | null>(null);
  const selectPage = (page: WorkspacePage, index: number, event: MouseEvent) => {
    setActivePageId(page.id); setSelectedElementId(""); setSelectedExisting(null); setEditingTextId("");
    if (event.shiftKey && rangeAnchor.current !== null) { const start = Math.min(rangeAnchor.current, index); const end = Math.max(rangeAnchor.current, index); setSelected(pagesRef.current.slice(start, end + 1).map((item) => item.id)); return; }
    rangeAnchor.current = index; setActivePageId(page.id); setSelected((current) => current.includes(page.id) ? current.filter((id) => id !== page.id) : [...current, page.id]);
  };
  const reorderPage = (fromId: string, toId: string) => { const list = [...pagesRef.current]; const from = list.findIndex((page) => page.id === fromId); const to = list.findIndex((page) => page.id === toId); if (from < 0 || to < 0 || from === to) return; const [page] = list.splice(from, 1); list.splice(to, 0, page); setPagesAndDirty(list); };
  const movePageToIndex = (pageId: string, requestedIndex: number) => {
    const list = [...pagesRef.current]; const from = list.findIndex((page) => page.id === pageId);
    if (from < 0 || !Number.isFinite(requestedIndex)) return;
    const target = Math.max(0, Math.min(list.length - 1, requestedIndex));
    if (from === target) return;
    const [page] = list.splice(from, 1); list.splice(target, 0, page); setPagesAndDirty(list);
  };

  const replaceSelected = () => {
    const source = sourceById.get(replacementSource); if (!source || !selected.length) return;
    const picked = pagesFromExpression(replacementPages, source.pdf.numPages);
    if (!picked.length) { setError(t("替换来源页码无效。")); return; }
    const current = pagesRef.current; const targetIndexes = current.map((page, index) => selected.includes(page.id) ? index : -1).filter((index) => index >= 0);
    const at = Math.min(...targetIndexes); const replacement = picked.map((sourcePageIndex) => ({ id: uid(), sourceId: source.id, sourcePageIndex, rotation: 0, elements: [] as EditorElement[] }));
    const filtered = current.filter((page) => !selected.includes(page.id)); filtered.splice(Math.min(at, filtered.length), 0, ...replacement);
    setPagesAndDirty(filtered); setSelected(replacement.map((page) => page.id)); if (replacement[0]) setActivePageId(replacement[0].id);
    setStatus(translateFormat(language, "已用 {count} 个来源页面替换选中内容。", { count: replacement.length }));
  };

  const placeElement = (point: { x: number; y: number }, targetPageId = activePage?.id, pageAspect = 1) => {
    const targetPage = pagesRef.current.find((page) => page.id === targetPageId);
    if (!targetPage || !placementMode) return;
    let element: EditorElement;
    if (placementMode === "text") {
      if (!textValue.trim()) { setError(t("请先输入要添加的文字。")); setPlacementMode(null); return; }
      element = { id: uid(), type: "text", ...point, width: .36, height: .2, text: textValue, fontSize: textSize, color: textColor, fontFamily, bold, italic };
    } else if (placementMode === "signature") {
      const dataUrl = signatureData || signatureImageData;
      if (!dataUrl) { setError(t("请先上传图片或在签名板上绘制签名。")); setPlacementMode(null); return; }
      const width = 0.28; const imageAspect = signatureImageSize.height / signatureImageSize.width;
      const height = Math.min(.35, width * imageAspect / Math.max(.1, pageAspect));
      element = { id: uid(), type: "signature", ...point, width, height, dataUrl };
    } else { const size = .04; element = { id: uid(), type: "mark", x: Math.max(0, point.x - size / 2), y: Math.max(0, point.y - size / 2), width: size, height: size, symbol: placementMode, color: placementMode === "check" ? markColor : "#bb3030" }; }
    setPagesAndDirty(pagesRef.current.map((page) => page.id === targetPage.id ? { ...page, elements: [...page.elements, element] } : page));
    setActivePageId(targetPage.id);
    setSelectedElementId(element.id);
    setPlacementMode(null); setStatus(t(placementMode === "text" ? "文字已添加到页面。" : placementMode === "signature" ? "签名已添加到页面。" : "勾选标记已添加到页面。"));
  };
  const updateTextElement = (id: string, patch: Partial<ExistingTextBlock>, record = true, pageId?: string) => {
    const targetPageId = pageId || selectedExisting?.pageId || activePage?.id;
    if (!targetPageId) return;
    setPagesAndDirty(pagesRef.current.map((page) => {
      if (page.id !== targetPageId) return page;
      const alreadyTracked = page.elements.some((element) => element.id === id);
      if (!alreadyTracked && selectedExisting?.id === id) return { ...page, elements: [...page.elements, { ...selectedExisting, pageId: targetPageId, ...patch }] };
      return { ...page, elements: page.elements.map((element) => element.id === id && element.type === "text" ? { ...element, ...patch } : element) };
    }), record);
  };
  const updateWorkspaceElement = (id: string, patch: Partial<EditorElement>, pageId: string) => {
    setPagesAndDirty(pagesRef.current.map((page) => page.id === pageId ? { ...page, elements: page.elements.map((element) => element.id === id ? { ...element, ...patch } as EditorElement : element) } : page));
  };
  const toggleNativeCheckbox = (block: DetectedCheckbox, checked: boolean) => {
    const pageId = block.pageId || activePage?.id; if (!pageId) return;
    setPagesAndDirty(pagesRef.current.map((page) => {
      if (page.id !== pageId) return page;
      const existing = page.elements.some((element) => element.type === "checkbox" && element.id === block.id);
      const checkbox = { ...block, pageId, checked, color: page.elements.find((element): element is DetectedCheckbox => element.type === "checkbox" && element.id === block.id)?.color || markColor };
      const elements = page.elements.map((element) => element.type === "checkbox" && checked && element.widgetName === block.widgetName ? { ...element, checked: element.id === block.id ? checked : false } : element);
      return { ...page, elements: existing ? elements.map((element) => element.type === "checkbox" && element.id === block.id ? checkbox : element) : [...elements, checkbox] };
    }));
    setMarkColor(block.color || markColor);
    setSelectedElementId(block.id); setActivePageId(pageId);
  };
  const handleSignatureDraw = (dataUrl: string) => {
    setSignatureData(dataUrl); setSignatureImageFile(null); setSignatureImageData("");
    const image = new Image(); image.onload = () => setSignatureImageSize({ width: image.naturalWidth, height: image.naturalHeight }); image.src = dataUrl;
  };
  const removeSelectedElement = () => {
    if (!selectedElementId) return;
    const targetPageId = selectedExisting?.pageId || activePage?.id;
    const targetPage = pagesRef.current.find((page) => page.id === targetPageId);
    if (!targetPage) return;
    const existing = targetPage.elements.find((element) => element.id === selectedElementId && element.type === "text");
    if ((existing?.type === "text" && existing.originalText !== undefined) || selectedExisting?.id === selectedElementId) {
      updateTextElement(selectedElementId, { text: "" }, true, targetPage.id); setSelectedExisting(null); setSelectedElementId(""); setEditingTextId(""); return;
    }
    setPagesAndDirty(pagesRef.current.map((page) => page.id === targetPage.id ? { ...page, elements: page.elements.filter((element) => element.id !== selectedElementId) } : page));
    setSelectedElementId(""); setSelectedExisting(null); setEditingTextId("");
  };
  const renderElementOverlay = async (page: WorkspacePage, source: SourcePdf) => {
    const overlayElements = page.elements.filter((element) => element.type === "signature" || element.type === "mark" || (element.type === "text" && !element.widgetName) || (element.type === "checkbox" && !element.widgetName));
    if (!overlayElements.length) return "";
    const pdfPage = await source.pdf.getPage(page.sourcePageIndex + 1); const rotation = ((pdfPage.rotate + page.rotation) % 360 + 360) % 360;
    const viewport = pdfPage.getViewport({ scale: 2, rotation }); const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d"); if (!ctx) return "";
    await drawElements(ctx, canvas.width, canvas.height, viewport.scale, overlayElements);
    return canvas.toDataURL("image/png");
  };

  const saveTemplate = () => {
    if (!pages.length) { setError(t("请先导入 PDF，再保存工作流模板。")); return; }
    const name = window.prompt(t("给当前页面编排起个名字："), t("我的工作区模板")); if (!name?.trim()) return;
    const template: SavedTemplate = { id: uid(), name: name.trim(), pages: pages.map((page) => ({ fileName: sourceById.get(page.sourceId)?.file.name || "", sourcePageIndex: page.sourcePageIndex, rotation: page.rotation })) };
    const next = [...templates, template]; setTemplates(next); localStorage.setItem("pdf-workbench-workspace-templates", JSON.stringify(next)); setStatus(t("模板已保存在此浏览器中。")); setError("");
  };
  const applyTemplate = (template: SavedTemplate) => {
    const next: WorkspacePage[] = [];
    for (const item of template.pages) { const source = sources.find((entry) => entry.file.name === item.fileName); if (!source || item.sourcePageIndex >= source.pdf.numPages) { setError(translateFormat(language, "模板需要来源文件 {name}，请先添加该文件。", { name: item.fileName })); return; } next.push({ id: uid(), sourceId: source.id, sourcePageIndex: item.sourcePageIndex, rotation: item.rotation, elements: [] }); }
    setPagesAndDirty(next); setSelected([]); setStatus(translateFormat(language, "已将模板“{name}”应用到工作区。", { name: template.name }));
  };
  const removeTemplate = (id: string) => { const next = templates.filter((item) => item.id !== id); setTemplates(next); localStorage.setItem("pdf-workbench-workspace-templates", JSON.stringify(next)); };

  const writeHandle = async (handle: LocalFileHandle, blob: Blob) => {
    let permission: PermissionState = "granted"; if (handle.queryPermission) permission = await handle.queryPermission({ mode: "readwrite" });
    if (permission !== "granted" && handle.requestPermission) permission = await handle.requestPermission({ mode: "readwrite" });
    if (permission !== "granted") throw new Error(t("没有原文件的写入权限。请重新打开文件并授予读写权限。"));
    let writer: LocalWritable | null = null; try { writer = await handle.createWritable(); await writer.write(blob); await writer.close(); } catch (reason) { if (writer?.abort) await writer.abort().catch(() => undefined); throw reason; }
  };
  const compile = async () => {
    // Text editors commit on blur. If Save As is clicked while a textarea is
    // focused, its blur handler updates pagesRef synchronously before this
    // async compiler runs, while the rendered `pages` closure can still be stale.
    const workspacePages = pagesRef.current;
    if (!workspacePages.length) throw new Error(t("工作区至少需要一页。"));
    setBusy(true); setError(""); setStatus(t("正在编译并校验当前工作区…"));
    try {
      const used = [...new Set(workspacePages.map((page) => page.sourceId))]; const form = new FormData();
      used.forEach((id) => { const source = sourceById.get(id); if (!source) throw new Error(t("页面引用的来源文件无效。")); form.append("files", source.file, source.file.name); });
      const fileIndex = new Map(used.map((id, index) => [id, index]));
      const pageSpecs = await Promise.all(workspacePages.map(async (page) => {
        const checkboxEdits = page.elements.flatMap((element) => element.type === "checkbox" ? [{ name: element.widgetName, rect: element.widgetRect, checked: element.checked, color: element.color || markColor, onValueName: element.onValueName }] : []);
        const widgetEdits = page.elements.flatMap((element) => element.type === "text" && element.widgetName ? [{ name: element.widgetName, rect: element.widgetRect, value: element.text }] : []);
        return { sourceIndex: fileIndex.get(page.sourceId), pageIndex: page.sourcePageIndex, rotation: page.rotation, overlay: sourceById.has(page.sourceId) ? await renderElementOverlay(page, sourceById.get(page.sourceId)!) : "", widgetEdits, checkboxEdits };
      }));
      form.append("pages", JSON.stringify(pageSpecs));
      form.append("formMode", formExportMode);
      const response = await fetch("/api/workspace/compile", { method: "POST", body: form }); if (!response.ok) throw new Error(await responseError(response, language));
      const blob = await response.blob(); const verification = await openPdf(blob); const document = await verification.promise;
      const actualPages = document.numPages; await verification.destroy();
      if (actualPages !== workspacePages.length) throw new Error(translateFormat(language, "输出页数校验失败：预期 {expected} 页，实际 {actual} 页。", { expected: workspacePages.length, actual: actualPages }));
      return blob;
    } finally { setBusy(false); }
  };
  const clearWorkspace = () => {
    pagesRef.current = []; setPages([]); setSources([]); setSelected([]); setActivePageId("");
    setSelectedElementId(""); setSelectedExisting(null); setEditingTextId(""); setPlacementMode(null); setTextValue(""); setSignatureData(""); setSignatureImageFile(null); setSignatureImageData("");
    setTextSize(14); setTextColor("#172235"); setFontFamily("Arial"); setBold(false); setItalic(false); setSignatureColor("#163f75"); setZoom(100); setWordLayoutMode("layout");
    setFocusMode(false); setShowPages(false); setTool("merge"); setReplacementSource(""); setReplacementPages("all"); setInsertPosition("end");
    pastRef.current = []; setPast([]); futureRef.current = []; setFuture([]);
    baselineRef.current = ""; setBaseline(""); dirtyRef.current = false; setDirty(false);
    setClearDialogOpen(false); setStatus(""); setError("");
    if (fileInput.current) fileInput.current.value = "";
    if (replacementInput.current) replacementInput.current.value = "";
  };
  const saveAs = async (choosePath = false): Promise<boolean> => {
    const name = (sources[0]?.file.name.replace(/\.pdf$/i, "") || "pdf-workspace") + "_modified.pdf";
    const picker = choosePath ? (window as FilePickerWindow).showSaveFilePicker : undefined;
    try {
      const fileChoice = picker
        ? picker({ suggestedName: name, types: [{ description: "PDF document", accept: { "application/pdf": [".pdf"] } }] }).then((handle) => ({ handle }), (reason: unknown) => ({ reason }))
        : null;
      if (fileChoice) {
        setBusy(true); setStatus(t("正在等待选择保存位置…"));
        const choice = await fileChoice;
        if ("reason" in choice) throw choice.reason;
        const blob = await compile();
        setBusy(true);
        await writeHandle(choice.handle, blob);
      } else {
        const blob = await compile(); download(blob, name);
      }
      baselineRef.current = JSON.stringify(pagesRef.current); setBaseline(baselineRef.current); dirtyRef.current = false; setDirty(false); setStatus(t("已另存为新 PDF，并通过页面结构校验。")); return true;
    } catch (reason) {
      if (choosePath && reason instanceof DOMException && reason.name === "AbortError") { setStatus(t("已取消保存，工作区未清空。")); return false; }
      const message = reason instanceof Error ? translateServerError(language, reason.message) : t("处理失败，请检查文件和页码设置。"); setError(message); setStatus(t("处理失败")); return false;
    } finally { setBusy(false); }
  };
  const requestClearWorkspace = () => {
    if (busy) return;
    if (dirtyRef.current) { setError(""); setClearDialogOpen(true); return; }
    clearWorkspace();
  };
  const saveAndClearWorkspace = async () => {
    if (busy) return;
    const saved = await saveAs(true);
    if (saved) clearWorkspace();
  };
  const exportEditableWord = async () => {
    if (!pages.length) { setError(t("请先将 PDF 添加到工作区。")); return; }
    setBusy(true); setError(""); setStatus(t("正在从工作区页面提取文字…"));
    try {
      const inputPages = pages.map((page) => {
        const source = sourceById.get(page.sourceId);
        if (!source) throw new Error(t("页面引用的来源文件无效。"));
        return { pdf: source.pdf, pageNumber: page.sourcePageIndex + 1, rotation: page.rotation, overlays: page.elements.flatMap((element) => element.type === "text" ? [{ text: element.text, x: element.x, y: element.y, width: element.width, fontSize: element.fontSize, fontFamily: element.fontFamily, color: element.color, bold: element.bold, italic: element.italic }] : []) };
      });
      const { buildEditableWord } = await import("./wordExport");
      const result = await buildEditableWord(inputPages, wordLayoutMode, (done, total) => setStatus(translateFormat(language, "正在提取文字：第 {done} / {total} 页…", { done, total })));
      const baseName = sources[0]?.file.name.replace(/\.pdf$/i, "") || "pdf-workspace";
      download(result.blob, `${baseName}_editable.docx`);
      setStatus(translateFormat(language, "Word 已导出：{pages} 页，{characters} 个文字字符。", { pages: result.pageCount, characters: result.characterCount }));
      if (result.pagesWithoutText) setStatus(translateFormat(language, "Word 已导出：{pages} 页，{characters} 个文字字符；{empty} 页没有可提取文字（可能是扫描页）。", { pages: result.pageCount, characters: result.characterCount, empty: result.pagesWithoutText }));
    } catch (reason) {
      setError(reason instanceof Error ? translateServerError(language, reason.message) : t("Word 导出失败。")); setStatus(t("处理失败"));
    } finally { setBusy(false); }
  };
  const replaceOriginal = async () => {
    const primary = sources.find((source) => pages.some((page) => page.sourceId === source.id) && source.handle);
    if (!primary?.handle) { setError(t("直接替换需要使用“打开原文件”导入目标 PDF；也可使用另存为。")); return; }
    try {
      const blob = await compile(); setStatus(t("正在安全替换原文件…")); const before = await primary.handle.getFile(); await writeHandle(primary.handle, blob);
      const entry: HistoryEntry = { kind: "file", handle: primary.handle, before: before.slice(0, before.size, "application/pdf"), after: blob, name: primary.handle.name, beforeDirty: dirtyRef.current, afterDirty: false };
      const stack = [...pastRef.current, entry]; pastRef.current = stack; setPast(stack); futureRef.current = []; setFuture([]);
      baselineRef.current = JSON.stringify(pagesRef.current); setBaseline(baselineRef.current); dirtyRef.current = false; setDirty(false); setStatus(translateFormat(language, "已替换 {name}，可使用撤销恢复原文件。", { name: primary.handle.name })); setError("");
    } catch (reason) { const detail = reason instanceof Error ? reason.message : ""; setError(detail ? `${t("替换未完成：文件被锁定或写入权限被拒绝，原文件未更改。")} ${detail}` : t("替换未完成，原文件未更改。")); setStatus(t("处理未完成")); }
  };

  const applyHistory = async (direction: "undo" | "redo") => {
    const from = direction === "undo" ? pastRef.current : futureRef.current; if (!from.length) return;
    const entry = from[from.length - 1]; setBusy(true); setError("");
    try {
      if (entry.kind === "pages") { const nextPages = direction === "undo" ? entry.before : entry.after; pagesRef.current = nextPages; setPages(nextPages); setSelected([]); const nextDirty = JSON.stringify(nextPages) !== baselineRef.current; dirtyRef.current = nextDirty; setDirty(nextDirty); }
      else { const data = direction === "undo" ? entry.before : entry.after; await writeHandle(entry.handle, data); const nextDirty = direction === "undo" ? true : entry.afterDirty; dirtyRef.current = nextDirty; setDirty(nextDirty); setStatus(direction === "undo" ? translateFormat(language, "已恢复 {name} 的上一版本。", { name: entry.name }) : translateFormat(language, "已重新应用对 {name} 的替换。", { name: entry.name })); }
      const source = direction === "undo" ? pastRef : futureRef; const target = direction === "undo" ? futureRef : pastRef; const sourceSetter = direction === "undo" ? setPast : setFuture; const targetSetter = direction === "undo" ? setFuture : setPast;
      const remaining = source.current.slice(0, -1); const targetStack = [...target.current, entry]; source.current = remaining; target.current = targetStack; sourceSetter(remaining); targetSetter(targetStack);
      if (entry.kind === "pages") setStatus(direction === "undo" ? t("已撤销上一步页面操作。") : t("已重做页面操作。"));
    } catch (reason) { const detail = reason instanceof Error ? reason.message : ""; setError(detail || t("恢复操作失败，仍可重试。")); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (busy) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && (key === "z" || key === "y")) {
        event.preventDefault();
        void applyHistory(key === "y" || (key === "z" && event.shiftKey) ? "redo" : "undo");
      } else if (key === "delete" && selectedElementId) {
        event.preventDefault(); removeSelectedElement();
      } else return;
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, past.length, future.length, selectedElementId]);

  const handleSelectElement = (id: string, pageId: string) => {
    setActivePageId(pageId); setSelectedElementId(id); setSelectedExisting(null);
    const element = pagesRef.current.find((page) => page.id === pageId)?.elements.find((item) => item.id === id);
    if (element?.type === "text") { setTextSize(element.fontSize); setTextSizeInput(String(element.fontSize)); setTextColor(element.color); setFontFamily(element.fontFamily || "Arial"); setBold(Boolean(element.bold)); setItalic(Boolean(element.italic)); }
    else if (element?.type === "mark" || element?.type === "checkbox") setMarkColor(element.color || markColor);
  };
  const handleSelectExisting = (block: ExistingTextBlock) => {
    if (block.pageId) setActivePageId(block.pageId);
    setSelectedExisting(block); setSelectedElementId(block.id); setTextSize(block.fontSize); setTextSizeInput(String(block.fontSize)); setTextColor(block.color); setFontFamily(block.fontFamily || "Arial"); setBold(Boolean(block.bold)); setItalic(Boolean(block.italic));
  };
  const handleCommitText = (id: string, value: string, pageId: string) => {
    const tracked = pagesRef.current.find((page) => page.id === pageId)?.elements.find((element) => element.id === id && element.type === "text");
    if (tracked?.type === "text" && tracked.text !== value) updateTextElement(id, { text: value }, true, pageId);
    else if (!tracked && selectedExisting?.id === id && selectedExisting.text !== value) updateTextElement(id, { text: value }, true, pageId);
    setEditingTextId("");
  };
  const applySelectedTextStyle = (patch: Partial<ExistingTextBlock>) => {
    if (!selectedElementId) return;
    updateTextElement(selectedElementId, patch, true, selectedExisting?.pageId || activePage?.id);
  };
  const applyMarkColor = (color: string) => {
    setMarkColor(color);
    const page = pagesRef.current.find((candidate) => candidate.elements.some((element) => element.id === selectedElementId));
    const selectedItem = page?.elements.find((element) => element.id === selectedElementId);
    if (page && (selectedItem?.type === "mark" || selectedItem?.type === "checkbox")) updateWorkspaceElement(selectedItem.id, { color }, page.id);
  };
  const activateMarkTool = (mode: "check" | "cross") => {
    setEditingTextId("");
    setPlacementMode(placementMode === mode ? null : mode);
  };
  const renderPagePreview = (workspacePage: WorkspacePage) => {
    const source = sourceById.get(workspacePage.sourceId);
    return source ? <PagePreview source={source} page={workspacePage} placementMode={placementMode} onPlace={placeElement} focusMode={focusMode} selectedElementId={selectedElementId} editingTextId={editingTextId} onSelectElement={handleSelectElement} onSelectExisting={handleSelectExisting} onEditText={setEditingTextId} onCommitText={handleCommitText} onUpdateElement={updateWorkspaceElement} onToggleCheckbox={toggleNativeCheckbox} markColor={markColor} zoom={zoom} /> : null;
  };
  const focusEditorToolbar = <div className="focus-toolbar"><button className={`button ${placementMode === "text" ? "button-primary" : "button-outline"}`} disabled={!textValue.trim()} onClick={() => setPlacementMode(placementMode === "text" ? null : "text")}>＋ {t("添加文字框")}</button><input className="new-text-content" aria-label={t("新文字内容")} value={textValue} onChange={(event) => setTextValue(event.target.value)} placeholder={t("输入要放到 PDF 上的文字")} /><select aria-label={t("选中文字字体")} value={fontFamily} onChange={(event) => { setFontFamily(event.target.value); applySelectedTextStyle({ fontFamily: event.target.value }); }}><option>Arial</option><option>Georgia</option><option>Times New Roman</option><option>Courier New</option></select><label>{t("字号")}<input aria-label={t("选中文字字号")} type="number" min="6" max="96" step="1" value={textSizeInput} onChange={(event) => setTextSizeInput(event.target.value)} onBlur={() => { const parsed = Number(textSizeInput); const value = Number.isFinite(parsed) && parsed > 0 ? Math.max(6, Math.min(96, parsed)) : textSize; setTextSize(value); setTextSizeInput(String(value)); applySelectedTextStyle({ fontSize: value }); }} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} /></label><label>{t("颜色")}<input aria-label={t("选中文字颜色")} type="color" value={textColor} onChange={(event) => { setTextColor(event.target.value); applySelectedTextStyle({ color: event.target.value }); }} /></label><label>{t("勾号颜色")}<input aria-label={t("勾号颜色")} type="color" value={markColor} onChange={(event) => applyMarkColor(event.target.value)} /></label><button className={`button button-small ${bold ? "button-primary" : "button-outline"}`} title={t("应用到选中的 PDF 文字或文字框")} disabled={!selectedElementId} onClick={() => { const value = !bold; setBold(value); applySelectedTextStyle({ bold: value }); }}><b>B</b></button><button className={`button button-small ${italic ? "button-primary" : "button-outline"}`} title={t("应用到选中的 PDF 文字或文字框")} disabled={!selectedElementId} onClick={() => { const value = !italic; setItalic(value); applySelectedTextStyle({ italic: value }); }}><i>I</i></button><button className="button button-outline" disabled={!selectedElementId} onClick={removeSelectedElement}>{t("删除选中内容")}</button><button className={`button button-outline ${placementMode === "signature" ? "button-primary" : ""}`} onClick={() => setPlacementMode(placementMode === "signature" ? null : "signature")}>{t("签名")}</button><button className={`button button-outline ${placementMode === "check" ? "button-primary" : ""}`} onClick={() => activateMarkTool("check")}>{t("添加勾号")}</button><button className={`button button-outline ${placementMode === "cross" ? "button-primary" : ""}`} onClick={() => activateMarkTool("cross")}>{t("添加叉号")}</button><button className="button button-outline" onClick={() => signatureImageInput.current?.click()}>＋ {t("上传签名图片")}</button><label className="stamp-background-toggle"><input type="checkbox" checked={removeLightImageBackground} onChange={(event) => setRemoveLightImageBackground(event.target.checked)} />{t("去除浅色背景")}</label><small className="existing-text-help">{selectedElementId ? t("样式会应用到当前选中的 PDF 文字") : t("先单击 PDF 文字或文字框，再调整字体、字号和颜色")}</small><button className="button button-primary" onClick={() => { setFocusMode(false); setShowPages(false); setPlacementMode(null); setTool("organize"); }}>{t("完成")}</button></div>;

  const tools: Tool[] = ["merge", "replace", "rotate", "organize", "editText", "pdfToWord", "batch"];
  return <LanguageContext.Provider value={language}><div className="app-shell unified-shell" onDragOver={(event) => event.preventDefault()} onDrop={onRootDrop}>
    <input ref={fileInput} type="file" accept="application/pdf,.pdf,.doc,.docx,.odt,.rtf,.png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff" multiple onChange={onInputChange} hidden />
    <input ref={originalInput} type="file" accept="application/pdf,.pdf" onChange={(event) => { const file = event.target.files?.[0]; if (file) void addFiles([file]); event.target.value = ""; }} hidden />
    <input ref={replacementInput} type="file" accept="application/pdf,.pdf" onChange={onReplacementInputChange} hidden /><input ref={signatureImageInput} type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" onChange={(event) => { const file = event.target.files?.[0]; if (file) { setSignatureImageFile(file); setSignatureData(""); setError(""); } event.target.value = ""; }} hidden />
    {clearDialogOpen && <div className="clear-dialog-backdrop"><section className="clear-dialog" role="alertdialog" aria-modal="true" aria-labelledby="clear-dialog-title" aria-describedby="clear-dialog-description"><div className="clear-dialog-icon">!</div><h2 id="clear-dialog-title">{t("你有尚未保存的更改。清空工作区前要先保存吗？")}</h2><p id="clear-dialog-description">{t("保存并清空会先生成经过校验的 PDF 副本；保存被取消或失败时，当前工作区会保留。")}</p>{!pages.length && <p className="clear-dialog-note">{t("当前工作区没有页面，无法另存为 PDF；可选择不保存并清空，或取消。")}</p>}{busy && status && <p className="clear-dialog-progress"><span className="spinner" />{status}</p>}{error && <p className="clear-dialog-error" role="alert">{error}</p>}<div className="clear-dialog-actions"><button className="button button-outline" autoFocus disabled={busy} onClick={() => setClearDialogOpen(false)}>{t("取消")}</button><button className="button button-outline clear-discard-button" disabled={busy} onClick={clearWorkspace}>{t("不保存")}</button><button className="button button-primary" disabled={busy || !pages.length} onClick={() => void saveAndClearWorkspace()}>{busy ? t("正在保存…") : t("保存并清空")}</button></div></section></div>}
    {sidebarOpen && <button className="sidebar-overlay" aria-label={t("关闭导航菜单")} onClick={() => setSidebarOpen(false)} />}
    <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
      <div className="brand"><div className="brand-mark">P</div><div><strong>PDF Workbench</strong><small>{t("本地页面管理")}</small></div></div>
      <div className="nav-caption">{t("工作区工具")}</div>
      <nav>{tools.map((id) => <button key={id} className={`nav-item ${tool === id ? "nav-item-active" : ""}`} aria-current={tool === id ? "page" : undefined} onClick={() => { setTool(id); if (id === "editText") { setFocusMode(true); setPlacementMode(null); } else if (focusMode) { setFocusMode(false); setPlacementMode(null); } setSidebarOpen(false); }}><span className="nav-icon">{toolInfo[id].icon}</span>{t(toolInfo[id].title)}</button>)}</nav>
      <section className={`side-tool-panel ${focusMode ? "side-tool-panel-hidden" : ""}`}><strong>{t(toolInfo[tool].title)}</strong><p>{t(toolInfo[tool].subtitle)}</p>
        {tool === "merge" && <><label className="side-label">{t("新页面插入位置")}<select value={insertPosition} onChange={(event) => setInsertPosition(event.target.value)}><option value="end">{t("文档末尾")}</option><option value="start">{t("文档开头")}</option><option value="selection">{t("选中页面之后")}</option></select></label><button className="button button-primary side-action" onClick={pickAddFiles}>＋ {t("添加 PDF、Word 或图片")}</button><p className="side-hint">{t("Word 文档会转换为 PDF 页面；图片会按每张图片生成一页。")}</p><p className="side-hint">{t("Word 转换需要本机安装 LibreOffice；PDF 和图片可直接使用。")}</p></>}
        {tool === "rotate" && <div className="side-button-grid"><button className="button button-outline" disabled={!selected.length} onClick={() => rotatePages(selected, -90)}>↶ {t("左转 90°")}</button><button className="button button-outline" disabled={!selected.length} onClick={() => rotatePages(selected, 90)}>{t("右转 90°")} ↷</button><button className="button button-soft" disabled={!selected.length} onClick={() => rotatePages(selected, 180)}>{t("选中页旋转 180°")}</button><button className="button button-soft" disabled={!pages.length} onClick={() => rotatePages(pages.map((page) => page.id), 180)}>{t("全部旋转 180°")}</button></div>}
        {tool === "replace" && <><button className="button button-outline side-action" onClick={() => replacementInput.current?.click()}>＋ {t("添加替换来源 PDF")}</button><label className="side-label">{t("替换来源 PDF")}<select value={replacementSource} onChange={(event) => setReplacementSource(event.target.value)}>{sources.map((source) => <option key={source.id} value={source.id}>{source.file.name}</option>)}</select></label><label className="side-label">{t("来源页码")}<input value={replacementPages} onChange={(event) => setReplacementPages(event.target.value)} placeholder="all / 1,3-5" /></label><button className="button button-primary side-action" disabled={!selected.length || !sources.length} onClick={replaceSelected}>{t("替换选中页面")}</button><p className="side-hint">{t("来源页按顺序插入到最早选中位置；原选中页会移除。")}</p></>}
        {tool === "organize" && <><button className="button button-outline side-action" disabled={!selected.length} onClick={() => deletePages(selected)}>{t("删除选中页面")} ({selected.length})</button><p className="side-hint">{t("拖动中央页面缩略图即可重新排序。")}</p></>}
        {tool === "editText" && <><p className="side-hint">{t("文字编辑会保留在当前工作区页面中，可通过顶部撤销与重做恢复。")}</p><button className="button button-primary side-action" disabled={!activePage} onClick={() => setPlacementMode("text")}>＋ {t("添加文字框")}</button></>}
        {tool === "pdfToWord" && <p className="side-hint">{translateFormat(language, "将 {count} 个工作区页面导出为标准 DOCX 文件。", { count: pages.length })}</p>}
        {tool === "batch" && <><button className="button button-outline side-action" onClick={saveTemplate}>＋ {t("保存当前工作区模板")}</button><div className="side-template-list">{templates.map((template) => <div key={template.id} className="side-template"><button onClick={() => applyTemplate(template)}>{template.name}<small>{template.pages.length} {t("页")}</small></button><button aria-label={t("删除模板")} onClick={() => removeTemplate(template.id)}>×</button></div>)}{!templates.length && <p className="side-hint">{t("保存后的模板可在载入相同 PDF 时重用页面顺序和旋转设置。")}</p>}</div></>}
      </section>
      <div className="sidebar-bottom"><div className="local-badge"><span />{t("本地工作区")}</div><div className="sidebar-privacy"><div className="privacy-icon">◉</div><div><strong>{t("本机处理")}</strong><p>{t("文件只发送到此电脑上的本地服务。")}</p></div></div></div>
    </aside>
    <main className="main-shell unified-main">
      <header className="topbar unified-topbar"><div className="topbar-title"><button className="menu-toggle" aria-label={t("打开导航菜单")} aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}>☰</button><div className="document-title"><strong>{sources[0]?.file.name || t("未命名工作区")}</strong><span>{translateFormat(language, "{count} 页", { count: pages.length })}{dirty ? ` · ${t("未保存更改")}` : ""}</span></div><button className="button button-outline button-small new-clear-button" aria-label={t("新建 / 清空")} title={t("清空工作区") } disabled={busy} onClick={requestClearWorkspace}>{t("新建 / 清空")}</button></div><div className="topbar-actions"><button className="button button-outline button-small" disabled={!past.length || busy} onClick={() => void applyHistory("undo")}>↶ {t("撤销")}</button><button className="button button-outline button-small" disabled={!future.length || busy} onClick={() => void applyHistory("redo")}>↷ {t("重做")}</button><button className="button button-outline button-small" disabled={!pages.length || busy || !sources.some((source) => source.handle && pages.some((page) => page.sourceId === source.id))} title={t("使用打开时保留的文件句柄安全覆盖原始 PDF")} onClick={() => void replaceOriginal()}>{t("替换原文件")}</button><select className="form-export-mode" aria-label={t("表单导出模式")} title={t("表单导出模式")} value={formExportMode} onChange={(event) => setFormExportMode(event.target.value as "preserve" | "flatten")}><option value="preserve">{t("保留交互表单")}</option><option value="flatten">{t("扁平化表单")}</option></select><button className="button button-primary button-small" disabled={!pages.length || busy} onClick={() => void saveAs()}>{t("另存为")}</button><button className="language-toggle" onClick={() => setLanguage(language === "en" ? "zh" : "en")}>{language === "en" ? "中文" : "EN"}</button></div></header>
      <div className="work-area unified-work-area">
      {!focusMode && <div className="workspace-toolbar"><div><span className="eyebrow">{t("文档工作区")}</span><h1>{currentTool.title}</h1><p>{currentTool.subtitle}</p></div><div className="workspace-actions"><button className="button button-outline" onClick={openOriginal}>{t("打开原文件")}</button><button className="button button-primary" onClick={pickAddFiles}>＋ {t("添加文件")}</button></div></div>}
        {tool === "pdfToWord" ? <section className="panel word-export-panel">
          <div className="panel-heading"><div><h2>{t("PDF 转可编辑 Word（DOCX）")}</h2><p>{t("从当前工作区的页面顺序直接提取文字，无需重新上传 PDF。")}</p></div><span className="count-pill">{translateFormat(language, "{count} 个页面", { count: pages.length })}</span></div>
          {!pages.length && <div className="word-empty-state"><p>{t("请先在工作区打开或添加 PDF。")}</p><button className="button button-primary" onClick={openOriginal}>{t("打开原文件")}</button><button className="button button-outline" onClick={pickAddFiles}>＋ {t("添加文件")}</button></div>}
          <fieldset className="word-layout-options"><legend>{t("导出选项")}</legend>
            <label className={wordLayoutMode === "layout" ? "word-option-selected" : ""}><input type="radio" name="word-layout" value="layout" checked={wordLayoutMode === "layout"} onChange={() => setWordLayoutMode("layout")} /><span><strong>{t("提取文字并尽量保留版式")}</strong><small>{t("按 PDF 页面顺序重建文字行、缩进、标题层级和基本字体样式。")}</small></span></label>
            <label className={wordLayoutMode === "flow" ? "word-option-selected" : ""}><input type="radio" name="word-layout" value="flow" checked={wordLayoutMode === "flow"} onChange={() => setWordLayoutMode("flow")} /><span><strong>{t("纯文字流")}</strong><small>{t("合并相邻文字行，适合后续重新编辑和排版。")}</small></span></label>
          </fieldset>
          <div className="word-scan-note"><strong>{t("关于扫描版 PDF")}</strong><p>{t("当前导出会提取 PDF 中已有的数字文字，不包含 OCR。扫描图片页不会自动转换成可编辑文字；导出时会显示没有可提取文字的页数。")}</p></div>
          <div className="word-export-footer"><span>{translateFormat(language, "{files} 个来源文件 · {pages} 个当前工作区页面", { files: sources.length, pages: pages.length })}</span><button className="button button-primary" disabled={!pages.length || busy} onClick={() => void exportEditableWord()}>{busy ? t("正在生成 DOCX…") : t("导出为可编辑 Word（.docx）")}</button></div>
        </section> : pages.length === 0 ? <section className="workspace-empty" onClick={pickAddFiles}><span className="empty-upload-icon">↑</span><h2>{t("将 PDF、Word 或图片拖放到此处")}</h2><p>{t("Word 文件将转换为 PDF；图片会各自生成页面，再在同一工作区进行合并与编辑。")}</p><button className="button button-primary" onClick={(event) => { event.stopPropagation(); pickAddFiles(); }}>{t("浏览文件")}</button></section> : <section className={`panel unified-canvas ${focusMode ? "focus-mode" : ""}`}>
          {!focusMode && <div className="panel-heading"><div><h2>{t("工作区页面")}</h2><p>{t("勾选或 Shift 点击选择页面；拖动卡片调整顺序。所有更改会保留在当前工作区。")}</p></div><div className="selection-actions"><span className="count-pill">{translateFormat(language, "已选 {count} 页 / 共 {total} 页", { count: selected.length, total: pages.length })}</span><button className="button-link" onClick={() => setSelected(pages.map((page) => page.id))}>{t("全选")}</button><button className="button-link" onClick={() => setSelected([])}>{t("清除选择")}</button></div></div>}
          <div className={`workspace-stage ${focusMode ? "stage-focus" : ""} ${focusMode && showPages ? "focus-pages-open" : ""}`}>
            {(!focusMode || showPages) && <aside className="workspace-page-rail"><div className="page-rail-toolbar"><strong>{translateFormat(language, "{count} 页", { count: pages.length })}</strong><button className="button button-small button-outline" onClick={pickAddFiles}>＋ {t("添加")}</button><button className="button-link" onClick={() => setSelected(pages.map((page) => page.id))}>{t("全选")}</button><button className="button-link" onClick={() => setSelected([])}>{t("清除选择")}</button><button className="button button-small button-outline page-rail-delete" disabled={!selected.length} onClick={() => deletePages(selected)}>{t("删除选中页面")} ({selected.length})</button></div><div className="workspace-page-grid">{pages.map((page, index) => { const source = sourceById.get(page.sourceId); return source ? <PageTile key={page.id} source={source} page={page} index={index} totalPages={pages.length} selected={selected.includes(page.id)} onSelect={(event) => selectPage(page, index, event)} onMovePage={(targetIndex) => movePageToIndex(page.id, targetIndex)} onRotate={(amount) => rotatePages([page.id], amount)} onDelete={() => deletePages([page.id])} onDragStart={(event) => event.dataTransfer.setData("text/plain", page.id)} onDrop={(event) => { const from = event.dataTransfer.getData("text/plain"); if (from) reorderPage(from, page.id); }} /> : null; })}</div></aside>}
            <div className={`workspace-preview-column ${focusMode ? "continuous-preview-column" : ""}`} ref={previewColumn}>
              {focusMode ? <>
                {focusEditorToolbar}
                {placementMode === "signature" && <div className="signature-focus"><label>{t("笔迹颜色")}<input type="color" value={signatureColor} onChange={(event) => setSignatureColor(event.target.value)} /></label><SignaturePad color={signatureColor} onChange={handleSignatureDraw} /><span>{signatureData ? t("点击页面放置签名") : t("先在签名板上绘制签名")}</span></div>}
                <div className="continuous-page-flow">{pages.map((workspacePage, index) => <article className="continuous-page-card" key={workspacePage.id}><div className="continuous-page-label">{translateFormat(language, "第 {page} 页", { page: index + 1 })}</div>{renderPagePreview(workspacePage)}</article>)}</div>
              </> : activePage && activeSource ? <>
                <div className="preview-editor-heading"><div><strong>{translateFormat(language, "第 {page} 页预览", { page: pages.findIndex((page) => page.id === activePage.id) + 1 })}</strong><span>{translateFormat(language, "{count} 个元素", { count: activePage.elements.length })}</span></div><div className="preview-pager"><button className="button button-small button-outline" disabled={pages.indexOf(activePage) <= 0} onClick={() => { setActivePageId(pages[Math.max(0, pages.indexOf(activePage) - 1)].id); setSelectedElementId(""); setSelectedExisting(null); setEditingTextId(""); }}>‹</button><button className="button button-small button-outline" disabled={pages.indexOf(activePage) >= pages.length - 1} onClick={() => { setActivePageId(pages[Math.min(pages.length - 1, pages.indexOf(activePage) + 1)].id); setSelectedElementId(""); setSelectedExisting(null); setEditingTextId(""); }}>›</button><label className="zoom-control">{zoom}%<input aria-label={t("缩放")} type="range" min="60" max="160" step="10" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></label></div></div>
                {renderPagePreview(activePage)}
                <div className="page-editor-toolbar"><div className="editor-tool-tabs"><button className={tool === "rotate" ? "active" : ""} onClick={() => setTool("rotate")}>⟳ {t("旋转")}</button><button className="active" onClick={() => { setTool("editText"); setFocusMode(true); }}>{t("编辑文字")}</button><button className={placementMode === "signature" ? "active" : ""} onClick={() => setPlacementMode(placementMode === "signature" ? null : "signature")}>{t("签名")}</button></div>{placementMode === "signature" && <div className="editor-tool-controls"><label>{t("笔迹颜色")}<input type="color" value={signatureColor} onChange={(event) => setSignatureColor(event.target.value)} /></label><SignaturePad color={signatureColor} onChange={handleSignatureDraw} /><button className="button button-primary full-button" disabled={!signatureData} onClick={() => setPlacementMode("signature")}>{t("点击页面放置签名")}</button></div>}</div>
              </> : <div className="preview-editor-empty">{t("选择一个页面查看放大预览。")}</div>}
            </div>
          </div>
        </section>}
        {(!focusMode && (busy || status || error) || (focusMode && Boolean(error))) && <div className={`status-card ${error ? "status-error" : ""}`} role="status">{busy && <span className="spinner" />}<div><strong>{error ? t("处理未完成") : status}</strong>{error && <p>{error}</p>}</div></div>}
        {!focusMode && <footer className="app-footer"><span>PDF Workbench · {t("本地页面处理")}</span><span>{t("文件不会离开这台电脑")}</span></footer>}
      </div>
    </main>
  </div></LanguageContext.Provider>;
}
