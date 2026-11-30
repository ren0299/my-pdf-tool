import { createContext, useContext, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { drawPdfPage, formatPages, openPdf, pagesFromExpression } from "./pdf";
import { translate, translateFormat, translateServerError, type Language } from "./i18n";

type Tool = "merge" | "replace" | "rotate" | "batch";
type Template = { id: string; name: string; targetPages: string; sourcePages: string; sourceNames: string[] };
type LocalWritable = { write(data: Blob): Promise<void>; close(): Promise<void>; abort?: () => Promise<void> };
type LocalFileHandle = { name: string; getFile(): Promise<File>; createWritable(): Promise<LocalWritable>; queryPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState>; requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState> };
type ReplaceBackup = { handle: LocalFileHandle; blob: Blob; name: string; timestamp: number; scope: "merge" | "original"; fileBefore?: File; fileAfter?: File };
type FilePickerWindow = Window & { showOpenFilePicker?: (options?: { types?: { description: string; accept: Record<string, string[]> }[]; multiple?: boolean }) => Promise<LocalFileHandle[]> };
type DropProps = { title: string; hint: string; multiple?: boolean; files: File[]; onFiles: (files: File[]) => void };
const LanguageContext = createContext<Language>("en");

const toolText: Record<Tool, { title: string; subtitle: string; icon: string }> = {
  merge: { title: "合并 PDF", subtitle: "排列文件顺序，将多个 PDF 合成一个文档。", icon: "▤" },
  replace: { title: "替换页面", subtitle: "从一个或多个 PDF 选取页面，替换目标文档中的指定页面。", icon: "⇄" },
  rotate: { title: "旋转页面", subtitle: "在缩略图工作区逐页、批量或整份文档旋转。", icon: "⟳" },
  batch: { title: "批量处理", subtitle: "将同一套页面替换规则应用于多份文档，并保存复用模板。", icon: "▦" },
};

function isPdf(file: File): boolean {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

function DropZone({ title, hint, multiple = false, files, onFiles }: DropProps) {
  const language = useContext(LanguageContext);
  const input = useRef<HTMLInputElement>(null);
  const accept = (items: FileList | File[]) => onFiles(Array.from(items).filter(isPdf));
  const drop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    accept(event.dataTransfer.files);
  };
  const change = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) accept(event.target.files);
    event.target.value = "";
  };
  return (
    <div className="drop-block">
      <div className="drop-title-row"><div><h3>{translate(language, title)}</h3><p>{translate(language, hint)}</p></div><button className="button button-outline button-small" onClick={() => input.current?.click()}>{translate(language, "浏览文件")}</button></div>
      <div className={`drop-zone ${files.length ? "drop-zone-filled" : ""}`} onDragOver={(event) => event.preventDefault()} onDrop={drop} onClick={() => input.current?.click()} role="button" tabIndex={0} onKeyDown={(event) => event.key === "Enter" && input.current?.click()}>
        <input ref={input} type="file" accept="application/pdf,.pdf" multiple={multiple} onChange={change} hidden />
        <span className="drop-icon">↑</span><strong>{translate(language, "拖放 PDF 文件到这里")}</strong><span className="muted">{translate(language, "或点击选择")} {translate(language, multiple ? "一个或多个文件" : "文件")}</span>
      </div>
      {!!files.length && <div className="file-chip-list">{files.map((file, index) => <div className="file-chip" key={`${file.name}-${file.lastModified}-${index}`}><span className="file-chip-icon">PDF</span><span className="file-chip-name" title={file.name}>{file.name}</span><span className="file-chip-size">{formatBytes(file.size)}</span><button aria-label={translateFormat(language, "移除 {name}", { name: file.name })} onClick={(event) => { event.stopPropagation(); onFiles(files.filter((_, item) => item !== index)); }}>×</button></div>)}</div>}
    </div>
  );
}

function formatBytes(size: number): string {
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function usePdfDocument(file: Blob | null) {
  const language = useContext(LanguageContext);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let loadingTask: ReturnType<typeof openPdf> extends Promise<infer Task> ? Task : never;
    setPdf(null);
    setError("");
    if (file) openPdf(file).then((task) => {
      loadingTask = task;
      if (!active) { void task.destroy(); return; }
      task.promise.then((document) => {
        if (active) setPdf(document);
        else void task.destroy();
      }).catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? translateServerError(language, reason.message) : translate(language, "无法读取这个 PDF"));
      });
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? translateServerError(language, reason.message) : translate(language, "无法读取这个 PDF"));
    });
    return () => {
      active = false;
      if (loadingTask) void loadingTask.destroy();
    };
  }, [file]);
  return { pdf, error };
}

function Thumbnail({ pdf, page, selected, rotation = 0, onClick, onRotate }: {
  pdf: PDFDocumentProxy; page: number; selected: boolean; rotation?: number;
  onClick: () => void; onRotate?: (degrees: number) => void;
}) {
  const language = useContext(LanguageContext);
  const wrapper = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [rendered, setRendered] = useState(false);
  useEffect(() => {
    const node = wrapper.current;
    if (!node || !("IntersectionObserver" in window)) { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: "300px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let active = true;
    if (visible && canvas.current) drawPdfPage(pdf, page, canvas.current).then(() => { if (active) setRendered(true); }).catch(() => undefined);
    return () => { active = false; };
  }, [pdf, page, visible]);
  return (
    <div className={`page-tile ${selected ? "page-tile-selected" : ""}`}>
      <button ref={wrapper} className="page-thumb-button" onClick={onClick} aria-pressed={selected}>
        <span className="page-canvas-wrap"><canvas ref={canvas} style={{ transform: `rotate(${rotation}deg)` }} />{!rendered && <span className="canvas-loading">···</span>}</span>
        <span className="page-tile-footer"><span className="selection-dot">{selected ? "✓" : ""}</span><span>{translateFormat(language, "第 {page} 页", { page })}</span>{rotation !== 0 && <small>{rotation}°</small>}</span>
      </button>
      {onRotate && <div className="page-tile-actions"><button title={translate(language, "逆时针旋转 90°")} onClick={() => onRotate(-90)}>↶</button><button title={translate(language, "顺时针旋转 90°")} onClick={() => onRotate(90)}>↷</button></div>}
    </div>
  );
}

function PageGrid({ file, selected, onToggle, rotations, onRotate, onPageCount, emptyText = "选择 PDF 后，页面缩略图会显示在这里。" }: {
  file: File | Blob | null; selected: number[]; onToggle: (page: number) => void;
  rotations?: Record<number, number>; onRotate?: (page: number, degrees: number) => void;
  onPageCount?: (count: number) => void; emptyText?: string;
}) {
  const language = useContext(LanguageContext);
  const { pdf, error } = usePdfDocument(file);
  useEffect(() => { if (pdf) onPageCount?.(pdf.numPages); else onPageCount?.(0); }, [pdf, onPageCount]);
  if (!file) return <div className="empty-pages"><span>▧</span>{translate(language, emptyText)}</div>;
  if (error) return <div className="empty-pages empty-error">{translateServerError(language, error)}</div>;
  if (!pdf) return <div className="empty-pages"><span className="spinner" />{translate(language, "正在读取 PDF 页面…")}</div>;
  return <div className="page-grid">{Array.from({ length: pdf.numPages }, (_, index) => {
    const number = index + 1;
    return <Thumbnail key={`${number}`} pdf={pdf} page={number} selected={selected.includes(number)} rotation={rotations?.[number] ?? 0} onClick={() => onToggle(number)} onRotate={onRotate ? (degrees) => onRotate(number, degrees) : undefined} />;
  })}</div>;
}

function PdfPreview({ file, page, label }: { file: Blob | null; page: number; label: string }) {
  const language = useContext(LanguageContext);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { pdf, error } = usePdfDocument(file);
  useEffect(() => { if (pdf && canvas.current) void drawPdfPage(pdf, Math.min(page, pdf.numPages), canvas.current); }, [pdf, page]);
  return <div className="preview-card"><div className="preview-card-head"><span>{translate(language, label)}</span>{file && <small>{translateFormat(language, "第 {page} 页", { page })}</small>}</div>{error ? <p className="inline-error">{translateServerError(language, error)}</p> : file ? <canvas ref={canvas} /> : <div className="preview-empty">{translate(language, "预览将在这里显示")}</div>}</div>;
}

async function getError(response: Response, language: Language): Promise<string> {
  try {
    const payload = await response.json() as { detail?: string };
    return payload.detail ? translateServerError(language, payload.detail) : translateFormat(language, "处理失败（HTTP {status}）", { status: response.status });
  } catch { return translateFormat(language, "处理失败（HTTP {status}）", { status: response.status }); }
}

function saveDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1200);
}

function getDownloadName(response: Response, fallback: string): string {
  const disposition = response.headers.get("content-disposition") || "";
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) return decodeURIComponent(encoded);
  return disposition.match(/filename="?([^";]+)"?/i)?.[1] || fallback;
}

export default function App() {
  const [language, setLanguage] = useState<Language>(() => localStorage.getItem("pdf-workbench-language") === "zh" ? "zh" : "en");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  useEffect(() => {
    localStorage.setItem("pdf-workbench-language", language);
    document.documentElement.lang = language === "en" ? "en" : "zh-CN";
  }, [language]);
  const [tool, setTool] = useState<Tool>("merge");
  const [mergeFiles, setMergeFiles] = useState<File[]>([]);
  const [mergeTargetHandle, setMergeTargetHandle] = useState<LocalFileHandle | null>(null);
  const [mergeTargetFile, setMergeTargetFile] = useState<File | null>(null);
  const [original, setOriginal] = useState<File[]>([]);
  const [originalHandle, setOriginalHandle] = useState<LocalFileHandle | null>(null);
  const [replaceBackups, setReplaceBackups] = useState<ReplaceBackup[]>([]);
  const [resultBlob, setResultBlob] = useState<Blob | null>(null);
  const [resultName, setResultName] = useState("modified.pdf");
  const [resultTool, setResultTool] = useState<Tool | null>(null);
  const [resultHandle, setResultHandle] = useState<LocalFileHandle | null>(null);
  const [resultTargetFile, setResultTargetFile] = useState<File | null>(null);
  useEffect(() => {
    if (!resultBlob) { setResultTool(null); setResultHandle(null); setResultTargetFile(null); }
  }, [resultBlob]);
  useEffect(() => {
    if (!sidebarOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") setSidebarOpen(false); };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [sidebarOpen]);
  const [sources, setSources] = useState<File[]>([]);
  const [batchOriginals, setBatchOriginals] = useState<File[]>([]);
  const [batchSources, setBatchSources] = useState<File[]>([]);
  const [targetPages, setTargetPages] = useState("7");
  const [sourcePages, setSourcePages] = useState("all");
  const [batchTarget, setBatchTarget] = useState("7");
  const [batchSourcePages, setBatchSourcePages] = useState("all");
  const [targetPageCount, setTargetPageCount] = useState(0);
  const [sourcePageCount, setSourcePageCount] = useState(0);
  const [rotationPageCount, setRotationPageCount] = useState(0);
  const [selectedRotationPages, setSelectedRotationPages] = useState<number[]>([]);
  const [rotations, setRotations] = useState<Record<number, number>>({});
  const [replacePreview, setReplacePreview] = useState<Blob | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [templates, setTemplates] = useState<Template[]>(() => {
    try { return JSON.parse(localStorage.getItem("pdf-workbench-templates") || "[]") as Template[]; } catch { return []; }
  });

  const selectedTool = { ...toolText[tool], title: translate(language, toolText[tool].title), subtitle: translate(language, toolText[tool].subtitle) };
  const targetSelection = useMemo(() => pagesFromExpression(targetPages, targetPageCount), [targetPages, targetPageCount]);
  const sourceSelection = useMemo(() => pagesFromExpression(sourcePages, sourcePageCount), [sourcePages, sourcePageCount]);

  const process = async (label: string, endpoint: string, form: FormData, fallback: string, delivery: "download" | "preview" | "result" = "download") => {
    const operationTool = tool;
    const operationHandle = operationTool === "merge" ? mergeTargetHandle : originalHandle;
    const operationTargetFile = operationTool === "merge" ? mergeTargetFile : original[0] || null;
    setBusy(true); setError(""); setStatus(label);
    try {
      const response = await fetch(endpoint, { method: "POST", body: form });
      if (!response.ok) throw new Error(await getError(response, language));
      const blob = await response.blob();
      const outputName = getDownloadName(response, fallback);
      if (delivery === "preview") setReplacePreview(blob);
      else if (delivery === "result") { setResultBlob(blob); setResultName(outputName); setResultTool(operationTool); setResultHandle(operationHandle); setResultTargetFile(operationTargetFile); }
      else saveDownload(blob, outputName);
      setStatus(translate(language, delivery === "preview" ? "替换预览已生成，可检查结果后再保存。" : delivery === "result" ? "输出已就绪：选择替换原文件或另存为。" : "处理完成，输出文件已通过校验并开始下载。"));
    } catch (reason) {
      const message = reason instanceof Error ? translateServerError(language, reason.message) : translate(language, "处理失败，请检查文件和页码设置。");
      setError(message); setStatus(translate(language, "处理失败"));
    } finally { setBusy(false); }
  };

  const runMerge = () => {
    const form = new FormData();
    mergeFiles.forEach((file) => form.append("files", file));
    setResultBlob(null);
    void process(translate(language, "正在本地合并并校验 PDF…"), "/api/merge", form, "merged.pdf", "result");
  };

  const replaceForm = () => {
    const form = new FormData();
    if (original[0]) form.append("original", original[0]);
    sources.forEach((file) => form.append("sources", file));
    form.append("target_pages", targetPages);
    form.append("source_pages", sourcePages);
    return form;
  };

  const runReplace = (preview: boolean) => {
    setResultBlob(null);
    setReplacePreview(null);
    void process(translate(language, preview ? "正在生成替换前后预览…" : "正在替换页面并校验输出…"), preview ? "/api/replace-preview" : "/api/replace", replaceForm(), "replaced.pdf", preview ? "preview" : "result");
  };

  const runBatch = () => {
    const form = new FormData();
    batchOriginals.forEach((file) => form.append("originals", file));
    batchSources.forEach((file) => form.append("sources", file));
    form.append("target_pages", batchTarget);
    form.append("source_pages", batchSourcePages);
    void process(translate(language, "正在逐份替换、校验并打包…"), "/api/batch-replace", form, "pdf-batch-results.zip");
  };

  const applyRotation = (pages: number[], degrees: number) => {
    setResultBlob(null);
    setRotations((current) => {
      const next = { ...current };
      pages.forEach((page) => {
        const angle = (((next[page] || 0) + degrees) % 360 + 360) % 360;
        if (angle) next[page] = angle;
        else delete next[page];
      });
      return next;
    });
  };

  const runRotation = () => {
    if (!original[0]) return;
    if (!Object.keys(rotations).length) { setError(translate(language, "请先通过缩略图按钮旋转至少一页。")); return; }
    const form = new FormData();
    form.append("file", original[0]);
    const zeroBased = Object.fromEntries(Object.entries(rotations).map(([page, angle]) => [Number(page) - 1, angle]));
    form.append("rotations", JSON.stringify(zeroBased));
    setResultBlob(null);
    void process(translate(language, "正在旋转页面并校验输出…"), "/api/rotate", form, "rotated.pdf", "result");
  };

  const openOriginalWithHandle = async () => {
    const pickerWindow = window as FilePickerWindow;
    if (!pickerWindow.showOpenFilePicker) return;
    try {
      const [handle] = await pickerWindow.showOpenFilePicker({ types: [{ description: "PDF document", accept: { "application/pdf": [".pdf"] } }], multiple: false });
      const file = await handle.getFile();
      setOriginalHandle(handle);
      setOriginal([file]);
      setResultBlob(null); setReplacePreview(null); setError(""); setStatus("");
      setRotations({}); setSelectedRotationPages([]);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setError(reason instanceof Error ? reason.message : translate(language, "无法打开所选文件。"));
    }
  };

  const openMergeTargetWithHandle = async () => {
    const pickerWindow = window as FilePickerWindow;
    if (!pickerWindow.showOpenFilePicker) return;
    try {
      const [handle] = await pickerWindow.showOpenFilePicker({ types: [{ description: "PDF document", accept: { "application/pdf": [".pdf"] } }], multiple: false });
      const file = await handle.getFile();
      setMergeTargetHandle(handle);
      setMergeTargetFile(file);
      const existingIndex = mergeFiles.findIndex((item) => sameFile(item, file));
      setMergeFiles(existingIndex < 0 ? [...mergeFiles, file] : mergeFiles.map((item, index) => index === existingIndex ? file : item));
      setResultBlob(null); setError(""); setStatus("");
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setError(reason instanceof Error ? reason.message : translate(language, "无法打开所选文件。"));
    }
  };

  const saveAsResult = () => {
    if (!resultBlob) return;
    saveDownload(resultBlob, resultName);
    setStatus(translate(language, "已另存为新文件，原文件未修改。"));
  };

  const writeToHandle = async (handle: LocalFileHandle, blob: Blob) => {
    let permission: PermissionState = "granted";
    if (handle.queryPermission) permission = await handle.queryPermission({ mode: "readwrite" });
    if (permission !== "granted" && handle.requestPermission) permission = await handle.requestPermission({ mode: "readwrite" });
    if (permission !== "granted") throw new Error(translate(language, "没有原文件的写入权限。请重新打开文件并授予读写权限。"));
    let writable: LocalWritable | null = null;
    try {
      // File System Access writes to a temporary backing store and commits atomically on close().
      writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
    } catch (reason) {
      if (writable?.abort) await writable.abort().catch(() => undefined);
      throw reason;
    }
  };

  const replaceOriginal = async () => {
    if (!resultHandle || !resultBlob || resultTool !== tool) return;
    const handle = resultHandle;
    const scope = tool === "merge" ? "merge" : "original";
    const targetFileBefore = resultTargetFile;
    setBusy(true); setError(""); setStatus(translate(language, "正在安全替换原文件…"));
    try {
      const previousFile = await handle.getFile();
      const replacedFile = new File([resultBlob], previousFile.name, { type: "application/pdf", lastModified: Date.now() });
      const backup: ReplaceBackup = { handle, blob: previousFile.slice(0, previousFile.size, previousFile.type), name: previousFile.name, timestamp: Date.now(), scope, ...(targetFileBefore ? { fileBefore: targetFileBefore, fileAfter: replacedFile } : {}) };
      await writeToHandle(handle, resultBlob);
      setReplaceBackups((history) => [...history, backup]);
      if (scope === "merge") {
        setMergeTargetFile((file) => file === targetFileBefore ? replacedFile : file);
        if (targetFileBefore) setMergeFiles((files) => files.map((file) => file === targetFileBefore ? replacedFile : file));
      } else if (scope === "original") {
        setOriginal((files) => originalHandle === handle ? [replacedFile] : files);
      }
      setResultBlob(null); setReplacePreview(null); setRotations({}); setSelectedRotationPages([]);
      setStatus(translateFormat(language, "已替换 {name}。可以撤销恢复原文件。", { name: previousFile.name }));
    } catch (reason) {
      const raw = reason instanceof Error ? reason.message : "";
      const isPermissionOrLock = /permission|denied|locked|busy|access/i.test(raw) || (reason instanceof DOMException && ["NotAllowedError", "NoModificationAllowedError", "InvalidStateError"].includes(reason.name));
      setError(raw ? `${translate(language, isPermissionOrLock ? "替换未完成：文件被锁定或写入权限被拒绝，原文件未更改。" : "替换未完成，原文件未更改。")} ${raw}` : translate(language, "替换未完成，原文件未更改。"));
      setStatus(translate(language, "处理未完成"));
    } finally { setBusy(false); }
  };

  const undoReplace = async () => {
    const backup = replaceBackups.at(-1);
    if (!backup) return;
    setBusy(true); setError(""); setStatus(translate(language, "正在恢复替换前的文件…"));
    try {
      await writeToHandle(backup.handle, backup.blob);
      const restoredFile = new File([backup.blob], backup.name, { type: "application/pdf", lastModified: Date.now() });
      setReplaceBackups((history) => {
        const remaining = history.slice(0, -1);
        for (let index = remaining.length - 1; index >= 0; index -= 1) {
          const previous = remaining[index];
          if (previous.scope === backup.scope && previous.handle === backup.handle) {
            remaining[index] = { ...previous, fileAfter: restoredFile };
            break;
          }
        }
        return remaining;
      });
      if (backup.scope === "merge") {
        setMergeFiles((files) => files.map((file) => file === backup.fileAfter ? restoredFile : file));
        setMergeTargetFile((file) => file === backup.fileAfter ? restoredFile : file);
      } else if (originalHandle === backup.handle) {
        setOriginal((files) => files.some((file) => file === backup.fileAfter) ? [restoredFile] : files);
      }
      setResultBlob(null); setReplacePreview(null); setRotations({}); setSelectedRotationPages([]);
      setStatus(translateFormat(language, "已恢复 {name} 的上一版本。", { name: backup.name }));
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : "";
      setError(detail ? `${translate(language, "撤销失败，备份仍保留，可重试。")} ${detail}` : translate(language, "撤销失败，备份仍保留，可重试。"));
      setStatus(translate(language, "处理未完成"));
    } finally { setBusy(false); }
  };

  const reorderMergeFile = (from: number, to: number) => {
    setResultBlob(null);
    setMergeFiles((files) => {
      const next = [...files]; const [item] = next.splice(from, 1); next.splice(to, 0, item); return next;
    });
  };

  const saveTemplate = () => {
    const templateSources = tool === "batch" ? batchSources : sources;
    const templateTarget = tool === "batch" ? batchTarget : targetPages;
    const templateSourcePages = tool === "batch" ? batchSourcePages : sourcePages;
    if (!templateSources.length) { setError(translate(language, "先添加替换来源 PDF，再保存模板。")); return; }
    const name = window.prompt(translate(language, "给这个替换规则起个名字："), translate(language, "我的替换规则"));
    if (!name?.trim()) return;
    const next = [...templates, { id: crypto.randomUUID(), name: name.trim(), targetPages: templateTarget, sourcePages: templateSourcePages, sourceNames: templateSources.map((file) => file.name) }];
    setTemplates(next); localStorage.setItem("pdf-workbench-templates", JSON.stringify(next)); setStatus(translate(language, "模板已保存在此浏览器中。")); setError("");
  };

  const loadTemplate = (template: Template) => {
    setResultBlob(null); setTargetPages(template.targetPages); setSourcePages(template.sourcePages); setStatus(translateFormat(language, "已载入“{name}”规则；请添加对应的来源 PDF。", { name: template.name })); setError("");
  };

  const navItems: { id: Tool; label: string }[] = [
    { id: "merge", label: translate(language, "合并 PDF") }, { id: "replace", label: translate(language, "替换页面") },
    { id: "rotate", label: translate(language, "旋转页面") }, { id: "batch", label: translate(language, "批量与模板") },
  ];

  return (
    <LanguageContext.Provider value={language}><div className="app-shell">
      {sidebarOpen && <button className="sidebar-overlay" aria-label={translate(language, "关闭导航菜单")} onClick={() => setSidebarOpen(false)} />}
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="brand"><div className="brand-mark">P</div><div><strong>{translate(language, "PDF 工作台")}</strong><small>{translate(language, "本地页面管理")}</small></div></div>
        <div className="nav-caption">{translate(language, "工具")}</div>
        <nav>{navItems.map((item) => <button key={item.id} aria-current={tool === item.id ? "page" : undefined} className={`nav-item ${tool === item.id ? "nav-item-active" : ""}`} onClick={() => { setTool(item.id); setError(""); setSidebarOpen(false); }}><span className="nav-icon">{toolText[item.id].icon}</span>{item.label}{tool === item.id && <span className="nav-active-mark" />}</button>)}</nav>
        <div className="sidebar-bottom"><div className="local-badge"><span />{translate(language, "本地工作区")}</div><div className="sidebar-privacy"><div className="privacy-icon">◉</div><div><strong>{translate(language, "本机处理")}</strong><p>{translate(language, "文件只发送到此电脑上的本地服务。")}</p></div></div></div>
      </aside>

      <main className="main-shell">
        <header className="topbar"><div className="topbar-title"><button className="menu-toggle" type="button" aria-label={translate(language, "打开导航菜单")} aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}>☰</button><div className="breadcrumbs"><span>{translate(language, "PDF 工具")}</span><b>/</b><strong>{selectedTool.title}</strong></div></div><div className="topbar-actions"><button className="button button-outline button-small" type="button" disabled={!replaceBackups.length || busy} onClick={() => void undoReplace()} title={replaceBackups.length ? translate(language, "恢复最近一次替换") : translate(language, "暂无可撤销的替换")}>↶ {translate(language, "撤销")}</button><button className="language-toggle" type="button" onClick={() => setLanguage(language === "en" ? "zh" : "en")} aria-label={translate(language, language === "en" ? "切换到中文" : "切换到英文")}>{language === "en" ? "中文" : "English"}</button></div></header>
        <div className="work-area">
          <div className="page-heading"><div><div className="eyebrow">DOCUMENT WORKSPACE</div><h1>{selectedTool.title}</h1><p>{selectedTool.subtitle}</p></div><div className="heading-badge"><span className="heading-icon">{selectedTool.icon}</span><span>{translate(language, "无需上传到云端")}</span></div></div>

          {tool === "merge" && <section className="panel"><div className="panel-heading"><div><h2>{translate(language, "文件列表")}</h2><p>{translate(language, "拖动文件卡片调整合并顺序")}</p></div><span className="count-pill">{translateFormat(language, "{count} 个文件", { count: mergeFiles.length })}</span></div>
            <DropZone title="添加 PDF 文件" hint="至少选择两个 PDF；拖入多个文件即可。" multiple files={mergeFiles} onFiles={(added) => { setResultBlob(null); setMergeFiles((old) => [...old, ...added.filter((file) => !old.some((item) => sameFile(item, file))) ]); }} />
            <button className="button button-outline button-small handle-picker" disabled={busy || !(window as FilePickerWindow).showOpenFilePicker} title={translate(language, "打开一个合并输入 PDF 作为直接替换目标。") } onClick={() => void openMergeTargetWithHandle()}>{translate(language, "选择替换目标 PDF")}</button>
            <p className="helper-text handle-help">{!(window as FilePickerWindow).showOpenFilePicker ? translate(language, "此浏览器不支持直接替换；请使用另存为。") : mergeTargetHandle && mergeTargetFile ? translateFormat(language, "合并结果将替换 {name}；该 PDF 已包含在合并列表中。", { name: mergeTargetFile.name }) : translate(language, "选择一个合并输入文件作为覆盖目标；如尚未添加，会自动加入列表。")}</p>
            {mergeFiles.length > 0 && <div className="merge-order-list">{mergeFiles.map((file, index) => <div className="merge-row" key={`${file.name}-${file.lastModified}`} draggable onDragStart={(event) => event.dataTransfer.setData("text/plain", String(index))} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); reorderMergeFile(Number(event.dataTransfer.getData("text/plain")), index); }}><span className="drag-handle">⠿</span><span className="order-number">{String(index + 1).padStart(2, "0")}</span><span className="file-mini-icon">PDF</span><span className="merge-file-name">{file.name}</span><span className="file-chip-size">{formatBytes(file.size)}</span><button className="icon-button" title={translate(language, "上移")} disabled={index === 0} onClick={() => reorderMergeFile(index, index - 1)}>↑</button><button className="icon-button" title={translate(language, "下移")} disabled={index === mergeFiles.length - 1} onClick={() => reorderMergeFile(index, index + 1)}>↓</button><button className="icon-button remove-button" title={translate(language, "移除")} onClick={() => { setResultBlob(null); if (file === mergeTargetFile) { setMergeTargetFile(null); setMergeTargetHandle(null); } setMergeFiles((old) => old.filter((item) => item !== file)); }}>×</button></div>)}</div>}
            <div className="panel-footer"><div className="footer-note"><span className="check-icon">✓</span>{translate(language, "合并结果会重新打开并检查页数与页面结构")}</div><button className="button button-primary" disabled={busy || mergeFiles.length < 2} onClick={runMerge}>{translate(language, "生成合并后的 PDF")} <span>→</span></button></div>
          </section>}

          {tool === "replace" && <>
            <div className="two-column"><section className="panel"><div className="panel-heading"><div><h2>{translate(language, "文件来源")}</h2><p>{translate(language, "设置目标文档和替换页面")}</p></div><span className="step-number">01</span></div>
              <DropZone title="目标 PDF" hint="选择要被修改的文档。" files={original} onFiles={(files) => { setOriginal(files.slice(0, 1)); setOriginalHandle(null); setResultBlob(null); setReplacePreview(null); }} />
              <button className="button button-outline button-small handle-picker" disabled={!(window as FilePickerWindow).showOpenFilePicker} title={translate(language, "直接替换需要浏览器支持文件访问，并通过此按钮打开目标 PDF。") } onClick={() => void openOriginalWithHandle()}>{translate(language, "打开原文件以启用替换")}</button>
              <p className="helper-text handle-help">{!(window as FilePickerWindow).showOpenFilePicker ? translate(language, "此浏览器不支持直接替换；请使用另存为。") : originalHandle ? translateFormat(language, "已取得 {name} 的读写句柄。", { name: originalHandle.name }) : translate(language, "使用上方按钮打开目标 PDF，才能启用直接替换。")}</p>
              <div className="divider" />
              <DropZone title="替换来源 PDF" hint="可按顺序添加多个 PDF，来源页码表达式会应用到每个文件。" multiple files={sources} onFiles={(files) => { setResultBlob(null); setSources((old) => [...old, ...files.filter((file) => !old.some((item) => sameFile(item, file))) ]); }} />
              <div className="form-grid"><label>{translate(language, "目标页码")} <input value={targetPages} onChange={(event) => { setResultBlob(null); setReplacePreview(null); setTargetPages(event.target.value); }} placeholder={translate(language, "例如 2,5,8-10")} /></label><label>{translate(language, "来源页码")} <input value={sourcePages} onChange={(event) => { setResultBlob(null); setReplacePreview(null); setSourcePages(event.target.value); }} placeholder={translate(language, "all 或 1,3,5-7")} /></label></div>
              <p className="helper-text">{translate(language, "目标页面会移除，来源页面按文件与页码顺序插入到最早目标页的位置。")}</p>
            </section><section className="panel settings-panel"><div className="panel-heading"><div><h2>{translate(language, "执行步骤")}</h2><p>{translate(language, "先检查预览，再导出文件")}</p></div><span className="step-number">02</span></div>
              <div className="step-card"><span className="step-check">1</span><div><strong>{translate(language, "选择目标页面")}</strong><p>{translate(language, "在下方缩略图中点选页面，或输入非连续页码。")}</p></div></div>
              <div className="step-card"><span className="step-check">2</span><div><strong>{translate(language, "选择来源页面")}</strong><p>{translate(language, "缩略图以第一个来源 PDF 为样本，页码规则应用于每个来源。")}</p></div></div>
              <div className="step-card"><span className="step-check">3</span><div><strong>{translate(language, "预览和导出")}</strong><p>{translate(language, "预览显示最早目标页替换前后的结果。")}</p></div></div>
              <div className="settings-actions"><button className="button button-outline" disabled={busy || !original.length || !sources.length} onClick={() => runReplace(true)}>{translate(language, "预览替换效果")}</button><button className="button button-primary" disabled={busy || !original.length || !sources.length} onClick={() => runReplace(false)}>{translate(language, "生成修改后的 PDF")} <span>→</span></button></div>
              <div className="template-inline"><strong>{translate(language, "快速套用模板")}</strong><button className="button-link" onClick={saveTemplate}>{translate(language, "＋ 保存当前规则")}</button>{templates.map((template) => <button key={template.id} className="template-row" onClick={() => loadTemplate(template)}><span>▧</span>{template.name}<small>{template.targetPages} ← {template.sourcePages}</small></button>)}</div>
            </section></div>
            {(original[0] || sources[0]) && <section className="panel thumbnail-panel"><div className="panel-heading"><div><h2>{translate(language, "页面缩略图")}</h2><p>{translate(language, "点击选择目标页；选择会同步到页码输入框。")}</p></div><span className="count-pill">{translateFormat(language, "已选 {count} 页", { count: targetSelection.length })}</span></div><div className="thumb-section-label"><span>{translateFormat(language, "目标文档 · {name}", { name: original[0]?.name || translate(language, "尚未选择") })}</span>{original[0] && <button className="button-link" onClick={() => { setResultBlob(null); setTargetPages("all"); }}>{translate(language, "选择全部")}</button>}</div><PageGrid file={original[0] || null} selected={targetSelection} onToggle={(page) => { setResultBlob(null); const next = new Set(targetSelection); next.has(page) ? next.delete(page) : next.add(page); setTargetPages(formatPages([...next])); }} onPageCount={setTargetPageCount} />
              {!!sources[0] && <><div className="thumb-section-label source-thumb-label"><span>{translateFormat(language, "来源文档样本 · {name}", { name: sources[0].name })}</span><div><span className="muted">{translate(language, "所选页码规则应用于全部来源 PDF　")}</span><button className="button-link" onClick={() => { setResultBlob(null); setSourcePages(""); }}>{translate(language, "清除来源选择")}</button><button className="button-link" onClick={() => { setResultBlob(null); setSourcePages("all"); }}>{translate(language, "选择全部")}</button></div></div><PageGrid file={sources[0]} selected={sourceSelection} onToggle={(page) => { setResultBlob(null); const next = new Set(sourceSelection); next.has(page) ? next.delete(page) : next.add(page); setSourcePages(formatPages([...next])); }} onPageCount={setSourcePageCount} />{sourcePages === "all" && <span className="muted source-all-note">{translate(language, "当前来源页码为 all，默认选择全部页面。点击缩略图可改为指定页。")}</span>}</>}
            </section>}
            {replacePreview && <section className="panel"><div className="panel-heading"><div><h2>{translate(language, "替换前后预览")}</h2><p>{translate(language, "查看目标页替换前后的页面效果。")}</p></div><button className="button button-outline button-small" onClick={() => saveDownload(replacePreview, "replacement-preview.pdf")}>{translate(language, "下载预览 PDF")}</button></div><div className="preview-grid"><PdfPreview file={original[0] || null} page={targetSelection[0] || 1} label="替换前 · 原页面" /><PdfPreview file={replacePreview} page={targetSelection[0] || 1} label="替换后 · 结果页面" /></div></section>}
          </>}

          {tool === "rotate" && <section className="panel rotation-workbench"><div className="panel-heading"><div><h2>{translate(language, "页面画布")}</h2><p>{translate(language, "单页独立操作，点击缩略图多选后可批量旋转。")}</p></div><span className="count-pill">{translateFormat(language, "已选 {selected} 页 · 待旋转 {pending} 页", { selected: selectedRotationPages.length, pending: Object.keys(rotations).length })}</span></div>
            <DropZone title="选择要旋转的 PDF" hint="加载后可直接在页面卡片上操作。" files={original} onFiles={(files) => { setOriginal(files.slice(0, 1)); setOriginalHandle(null); setResultBlob(null); setSelectedRotationPages([]); setRotations({}); }} />
            <button className="button button-outline button-small handle-picker" disabled={!(window as FilePickerWindow).showOpenFilePicker} title={translate(language, "直接替换需要浏览器支持文件访问，并通过此按钮打开目标 PDF。") } onClick={() => void openOriginalWithHandle()}>{translate(language, "打开原文件以启用替换")}</button>
            <p className="helper-text handle-help">{!(window as FilePickerWindow).showOpenFilePicker ? translate(language, "此浏览器不支持直接替换；请使用另存为。") : originalHandle ? translateFormat(language, "已取得 {name} 的读写句柄。", { name: originalHandle.name }) : translate(language, "使用上方按钮打开目标 PDF，才能启用直接替换。")}</p>
            {original[0] && <><div className="rotation-toolbar"><div><strong>{translate(language, "旋转操作")}</strong><span className="muted">{translate(language, "点击页面卡片进行多选")}</span></div><div className="rotation-buttons"><button className="button button-outline" disabled={!selectedRotationPages.length} onClick={() => applyRotation(selectedRotationPages, -90)}>{translate(language, "↶ 选中页左转")}</button><button className="button button-outline" disabled={!selectedRotationPages.length} onClick={() => applyRotation(selectedRotationPages, 90)}>{translate(language, "选中页右转 ↷")}</button><button className="button button-soft" disabled={!rotationPageCount} onClick={() => applyRotation(Array.from({ length: rotationPageCount }, (_, i) => i + 1), 90)}>{translate(language, "全部右转 90°")}</button><button className="button button-soft" disabled={!Object.keys(rotations).length} onClick={() => { setRotations({}); setSelectedRotationPages([]); }}>{translate(language, "清除操作")}</button></div></div><div className="rotation-canvas"><PageGrid file={original[0]} selected={selectedRotationPages} onToggle={(page) => setSelectedRotationPages((pages) => pages.includes(page) ? pages.filter((item) => item !== page) : [...pages, page])} rotations={rotations} onRotate={(page, degrees) => applyRotation([page], degrees)} onPageCount={setRotationPageCount} /><p className="muted rotation-help">{translate(language, "每张卡片的 ↶ / ↷ 按钮只旋转该页；页角会显示待处理角度。可使用 Ctrl+滚轮缩放浏览器页面。")}</p></div><div className="panel-footer"><div className="footer-note"><span className="check-icon">✓</span>{translate(language, "页面方向将在 PDF 中应用并校验后另存为")}</div><button className="button button-primary" disabled={busy || !Object.keys(rotations).length} onClick={runRotation}>{translate(language, "另存为并校验")} <span>→</span></button></div></>}
          </section>}

          {tool === "batch" && <div className="two-column"><section className="panel"><div className="panel-heading"><div><h2>{translate(language, "批量输入文件")}</h2><p>{translate(language, "逐份处理；一份失败不会中断其他文件。")}</p></div><span className="step-number">01</span></div><DropZone title="原 PDF 文件" hint="添加多个目标 PDF。" multiple files={batchOriginals} onFiles={(files) => setBatchOriginals((old) => [...old, ...files.filter((file) => !old.some((item) => sameFile(item, file)))])} /><div className="divider" /><DropZone title="替换来源 PDF" hint="来源 PDF 按此处顺序依次拼接。" multiple files={batchSources} onFiles={(files) => setBatchSources((old) => [...old, ...files.filter((file) => !old.some((item) => sameFile(item, file)))])} /><div className="form-grid"><label>{translate(language, "目标页码")} <input value={batchTarget} onChange={(event) => setBatchTarget(event.target.value)} placeholder="2,5,8-10" /></label><label>{translate(language, "来源页码")} <input value={batchSourcePages} onChange={(event) => setBatchSourcePages(event.target.value)} placeholder="all" /></label></div><button className="button button-primary full-button" disabled={busy || !batchOriginals.length || !batchSources.length} onClick={runBatch}>{translate(language, "批量处理并下载 ZIP")} <span>→</span></button><p className="helper-text">{translate(language, "输出文件和 batch-results.json 会一起放进 ZIP；每个 PDF 在本机单独校验。")}</p></section>
            <section className="panel settings-panel"><div className="panel-heading"><div><h2>{translate(language, "规则模板")}</h2><p>{translate(language, "保存在当前浏览器，不包含 PDF 内容。")}</p></div><span className="step-number">02</span></div><div className="template-explainer"><span>▧</span><p>{translate(language, "模板记录目标页码、来源页码和来源文件名。下次选择相同来源文件后即可重复使用。")}</p></div><button className="button button-outline full-button" onClick={saveTemplate}>{translate(language, "＋ 保存替换规则")}</button><div className="template-list">{templates.length ? templates.map((template) => <div className="template-card" key={template.id}><button onClick={() => { setTargetPages(template.targetPages); setSourcePages(template.sourcePages); setBatchTarget(template.targetPages); setBatchSourcePages(template.sourcePages); setStatus(translateFormat(language, "模板“{name}”已载入，请重新选择来源文件。", { name: template.name })); }}><strong>{template.name}</strong><span>{translateFormat(language, "目标 {target} · 来源 {source}", { target: template.targetPages, source: template.sourcePages })}</span><small>{template.sourceNames.join("、")}</small></button><button className="icon-button remove-button" title={translate(language, "删除模板")} onClick={() => { const next = templates.filter((item) => item.id !== template.id); setTemplates(next); localStorage.setItem("pdf-workbench-templates", JSON.stringify(next)); }}>×</button></div>) : <div className="empty-template">{translate(language, "还没有保存的模板")}</div>}</div></section></div>}

          {resultBlob && resultTool === tool && (tool === "merge" || tool === "replace" || tool === "rotate") && <div className="result-actions"><strong>{translate(language, "修改后的 PDF 已就绪")}</strong><div><button className="button button-outline" disabled={busy || !resultHandle} title={resultHandle ? "" : translate(language, resultTool === "merge" ? "请先选择替换目标 PDF。" : "请先通过“打开原文件以启用替换”选择 PDF。")} onClick={() => void replaceOriginal()}>{translate(language, "替换原文件")}</button><button className="button button-primary" disabled={busy} onClick={saveAsResult}>{translate(language, "另存为")}</button></div></div>}
          {(busy || status || error) && <div className={`status-card ${error ? "status-error" : ""}`} role="status">{busy ? <span className="spinner" /> : <span className={error ? "error-mark" : "status-check"}>{error ? "!" : "✓"}</span>}<div><strong>{error ? translate(language, "处理未完成") : status || translate(language, "正在处理")}</strong>{error && <p>{error}</p>}</div>{!busy && !error && replaceBackups.length > 0 && <button className="button button-outline button-small" onClick={() => void undoReplace()}>{translate(language, "撤销")}</button>}{busy && <div className="progress-track"><span /></div>}</div>}
          <footer className="app-footer"><span>{translate(language, "PDF 工作台 · 本地页面处理")}</span><span>{translate(language, "文件不会离开这台电脑")}</span></footer>
        </div>
      </main>
    </div></LanguageContext.Provider>
  );
}

function sameFile(a: File, b: File) { return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified; }

