import { createContext, useContext, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type MouseEvent } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { drawPdfPage, openPdf, pagesFromExpression } from "./pdf";
import { translate, translateFormat, translateServerError, type Language } from "./i18n";

type Tool = "merge" | "replace" | "rotate" | "organize" | "batch";
type LocalWritable = { write(data: Blob): Promise<void>; close(): Promise<void>; abort?: () => Promise<void> };
type LocalFileHandle = { name: string; getFile(): Promise<File>; createWritable(): Promise<LocalWritable>; queryPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState>; requestPermission?: (options: { mode: "readwrite" }) => Promise<PermissionState> };
type FilePickerWindow = Window & { showOpenFilePicker?: (options?: { types?: { description: string; accept: Record<string, string[]> }[]; multiple?: boolean }) => Promise<LocalFileHandle[]> };
type SourcePdf = { id: string; file: File; pdf: PDFDocumentProxy; handle?: LocalFileHandle };
type WorkspacePage = { id: string; sourceId: string; sourcePageIndex: number; rotation: number };
type SavedTemplate = { id: string; name: string; pages: { fileName: string; sourcePageIndex: number; rotation: number }[] };
type HistoryEntry =
  | { kind: "pages"; before: WorkspacePage[]; after: WorkspacePage[] }
  | { kind: "file"; handle: LocalFileHandle; before: Blob; after: Blob; name: string; beforeDirty: boolean; afterDirty: boolean };
const LanguageContext = createContext<Language>("en");
const toolInfo: Record<Tool, { title: string; subtitle: string; icon: string }> = {
  merge: { title: "添加 / 合并 PDF", subtitle: "将更多 PDF 页面追加到当前工作区。", icon: "＋" },
  replace: { title: "替换页面", subtitle: "用已导入 PDF 中的页面替换当前选中页面。", icon: "⇄" },
  rotate: { title: "旋转页面", subtitle: "直接调整选中页面或所有页面的方向。", icon: "⟳" },
  organize: { title: "删除 / 排序", subtitle: "删除页面，或拖动缩略图改变文档顺序。", icon: "▦" },
  batch: { title: "批量与模板", subtitle: "将已保存的页面编排方案应用到当前文档。", icon: "▤" },
};
const uid = () => crypto.randomUUID();
const isPdf = (file: File) => file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");

function PageTile({ source, page, index, selected, onSelect, onRotate, onDelete, onDragStart, onDrop }: {
  source: SourcePdf; page: WorkspacePage; index: number; selected: boolean;
  onSelect: (event: MouseEvent) => void; onRotate: (amount: number) => void; onDelete: () => void;
  onDragStart: (event: DragEvent<HTMLDivElement>) => void; onDrop: (event: DragEvent<HTMLDivElement>) => void;
}) {
  const language = useContext(LanguageContext);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const node = canvas.current?.parentElement;
    if (!node || !("IntersectionObserver" in window)) { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } }, { rootMargin: "250px" });
    observer.observe(node); return () => observer.disconnect();
  }, []);
  useEffect(() => { if (visible && canvas.current) void drawPdfPage(source.pdf, page.sourcePageIndex + 1, canvas.current).catch(() => undefined); }, [source.pdf, page.sourcePageIndex, visible]);
  return <div className={`page-tile workspace-page ${selected ? "page-tile-selected" : ""}`} draggable onDragStart={onDragStart} onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
    <button className="page-thumb-button" onClick={onSelect} aria-pressed={selected} title={translate(language, "按住 Shift 可连续选择页面")}>
      <span className="page-canvas-wrap"><canvas ref={canvas} style={{ transform: `rotate(${page.rotation}deg)` }} /><span className="page-number-badge">{index + 1}</span></span>
      <span className="page-tile-footer"><span className="selection-dot">{selected ? "✓" : ""}</span><span>{translateFormat(language, "第 {page} 页", { page: index + 1 })}</span>{page.rotation !== 0 && <small>{page.rotation}°</small>}</span>
    </button>
    <div className="page-tile-actions"><button title={translate(language, "逆时针旋转 90°")} onClick={() => onRotate(-90)}>↶</button><button title={translate(language, "顺时针旋转 90°")} onClick={() => onRotate(90)}>↷</button><button title={translate(language, "删除页面")} onClick={onDelete}>×</button></div>
  </div>;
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
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sources, setSources] = useState<SourcePdf[]>([]);
  const [pages, setPages] = useState<WorkspacePage[]>([]);
  const pagesRef = useRef(pages); pagesRef.current = pages;
  const [selected, setSelected] = useState<string[]>([]);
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
  const replacementInput = useRef<HTMLInputElement>(null);
  useEffect(() => { localStorage.setItem("pdf-workbench-language", language); document.documentElement.lang = language === "en" ? "en" : "zh-CN"; }, [language]);
  useEffect(() => { if (!sidebarOpen) return; const close = (event: KeyboardEvent) => { if (event.key === "Escape") setSidebarOpen(false); }; window.addEventListener("keydown", close); return () => window.removeEventListener("keydown", close); }, [sidebarOpen]);
  const t = (text: string) => translate(language, text);
  const currentTool = { ...toolInfo[tool], title: t(toolInfo[tool].title), subtitle: t(toolInfo[tool].subtitle) };
  const sourceById = useMemo(() => new Map(sources.map((source) => [source.id, source])), [sources]);

  const setPagesAndDirty = (next: WorkspacePage[], record = true) => {
    const before = pagesRef.current;
    if (record) { const stack = [...pastRef.current, { kind: "pages" as const, before, after: next }]; pastRef.current = stack; setPast(stack); futureRef.current = []; setFuture([]); }
    pagesRef.current = next; setPages(next); setSelected((current) => current.filter((id) => next.some((page) => page.id === id)));
    const nextDirty = JSON.stringify(next) !== baselineRef.current; dirtyRef.current = nextDirty; setDirty(nextDirty); setError("");
  };

  const addFiles = async (incoming: File[], handle?: LocalFileHandle) => {
    const files = incoming.filter(isPdf);
    if (!files.length) { setError(t("请选择 PDF 文件。")); return; }
    setBusy(true); setError(""); setStatus(t("正在读取 PDF 页面并添加到工作区…"));
    try {
      const added: SourcePdf[] = [];
      for (const file of files) {
        const task = await openPdf(file); const pdf = await task.promise;
        added.push({ id: uid(), file, pdf, ...(handle && files.length === 1 ? { handle } : {}) });
      }
      setSources((current) => [...current, ...added]);
      if (!replacementSource && added[0]) setReplacementSource(added[0].id);
      const incomingPages = added.flatMap((source) => Array.from({ length: source.pdf.numPages }, (_, sourcePageIndex) => ({ id: uid(), sourceId: source.id, sourcePageIndex, rotation: 0 })));
      const current = pagesRef.current;
      let at = current.length;
      if (insertPosition === "start") at = 0;
      else if (insertPosition === "selection" && selected.length) at = Math.max(...selected.map((id) => current.findIndex((page) => page.id === id))) + 1;
      const next = [...current.slice(0, at), ...incomingPages, ...current.slice(at)];
      setPagesAndDirty(next); setSelected(incomingPages.map((page) => page.id));
      setStatus(translateFormat(language, "已添加 {files} 个 PDF，共 {pages} 页。", { files: added.length, pages: incomingPages.length }));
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
    const picker = (window as FilePickerWindow).showOpenFilePicker; if (!picker) { fileInput.current?.click(); return; }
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
    if (event.shiftKey && rangeAnchor.current !== null) { const start = Math.min(rangeAnchor.current, index); const end = Math.max(rangeAnchor.current, index); setSelected(pagesRef.current.slice(start, end + 1).map((item) => item.id)); return; }
    rangeAnchor.current = index; setSelected((current) => current.includes(page.id) ? current.filter((id) => id !== page.id) : [...current, page.id]);
  };
  const reorderPage = (fromId: string, toId: string) => { const list = [...pagesRef.current]; const from = list.findIndex((page) => page.id === fromId); const to = list.findIndex((page) => page.id === toId); if (from < 0 || to < 0 || from === to) return; const [page] = list.splice(from, 1); list.splice(to, 0, page); setPagesAndDirty(list); };

  const replaceSelected = () => {
    const source = sourceById.get(replacementSource); if (!source || !selected.length) return;
    const picked = pagesFromExpression(replacementPages, source.pdf.numPages);
    if (!picked.length) { setError(t("替换来源页码无效。")); return; }
    const current = pagesRef.current; const targetIndexes = current.map((page, index) => selected.includes(page.id) ? index : -1).filter((index) => index >= 0);
    const at = Math.min(...targetIndexes); const replacement = picked.map((sourcePageIndex) => ({ id: uid(), sourceId: source.id, sourcePageIndex, rotation: 0 }));
    const filtered = current.filter((page) => !selected.includes(page.id)); filtered.splice(Math.min(at, filtered.length), 0, ...replacement);
    setPagesAndDirty(filtered); setSelected(replacement.map((page) => page.id));
    setStatus(translateFormat(language, "已用 {count} 个来源页面替换选中内容。", { count: replacement.length }));
  };

  const saveTemplate = () => {
    if (!pages.length) { setError(t("请先导入 PDF，再保存工作流模板。")); return; }
    const name = window.prompt(t("给当前页面编排起个名字："), t("我的工作区模板")); if (!name?.trim()) return;
    const template: SavedTemplate = { id: uid(), name: name.trim(), pages: pages.map((page) => ({ fileName: sourceById.get(page.sourceId)?.file.name || "", sourcePageIndex: page.sourcePageIndex, rotation: page.rotation })) };
    const next = [...templates, template]; setTemplates(next); localStorage.setItem("pdf-workbench-workspace-templates", JSON.stringify(next)); setStatus(t("模板已保存在此浏览器中。")); setError("");
  };
  const applyTemplate = (template: SavedTemplate) => {
    const next: WorkspacePage[] = [];
    for (const item of template.pages) { const source = sources.find((entry) => entry.file.name === item.fileName); if (!source || item.sourcePageIndex >= source.pdf.numPages) { setError(translateFormat(language, "模板需要来源文件 {name}，请先添加该文件。", { name: item.fileName })); return; } next.push({ id: uid(), sourceId: source.id, sourcePageIndex: item.sourcePageIndex, rotation: item.rotation }); }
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
    if (!pages.length) throw new Error(t("工作区至少需要一页。"));
    setBusy(true); setError(""); setStatus(t("正在编译并校验当前工作区…"));
    try {
      const used = [...new Set(pages.map((page) => page.sourceId))]; const form = new FormData();
      used.forEach((id) => { const source = sourceById.get(id); if (!source) throw new Error(t("页面引用的来源文件无效。")); form.append("files", source.file, source.file.name); });
      const fileIndex = new Map(used.map((id, index) => [id, index]));
      form.append("pages", JSON.stringify(pages.map((page) => ({ sourceIndex: fileIndex.get(page.sourceId), pageIndex: page.sourcePageIndex, rotation: page.rotation }))));
      const response = await fetch("/api/workspace/compile", { method: "POST", body: form }); if (!response.ok) throw new Error(await responseError(response, language));
      const blob = await response.blob(); const verification = await openPdf(blob); const document = await verification.promise;
      const actualPages = document.numPages; await verification.destroy();
      if (actualPages !== pages.length) throw new Error(translateFormat(language, "输出页数校验失败：预期 {expected} 页，实际 {actual} 页。", { expected: pages.length, actual: actualPages }));
      return blob;
    } finally { setBusy(false); }
  };
  const saveAs = async () => {
    try { const blob = await compile(); const name = (sources[0]?.file.name.replace(/\.pdf$/i, "") || "pdf-workspace") + "_modified.pdf"; download(blob, name); baselineRef.current = JSON.stringify(pagesRef.current); setBaseline(baselineRef.current); dirtyRef.current = false; setDirty(false); setStatus(t("已另存为新 PDF，并通过页面结构校验。")); }
    catch (reason) { const message = reason instanceof Error ? translateServerError(language, reason.message) : t("处理失败，请检查文件和页码设置。"); setError(message); setStatus(t("处理失败")); }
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

  const tools: Tool[] = ["merge", "replace", "rotate", "organize", "batch"];
  return <LanguageContext.Provider value={language}><div className="app-shell unified-shell" onDragOver={(event) => event.preventDefault()} onDrop={onRootDrop}>
    <input ref={fileInput} type="file" accept="application/pdf,.pdf" multiple onChange={onInputChange} hidden />
    <input ref={replacementInput} type="file" accept="application/pdf,.pdf" onChange={onReplacementInputChange} hidden />
    {sidebarOpen && <button className="sidebar-overlay" aria-label={t("关闭导航菜单")} onClick={() => setSidebarOpen(false)} />}
    <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
      <div className="brand"><div className="brand-mark">P</div><div><strong>PDF Workbench</strong><small>{t("本地页面管理")}</small></div></div>
      <div className="nav-caption">{t("工作区工具")}</div>
      <nav>{tools.map((id) => <button key={id} className={`nav-item ${tool === id ? "nav-item-active" : ""}`} aria-current={tool === id ? "page" : undefined} onClick={() => { setTool(id); setSidebarOpen(false); }}><span className="nav-icon">{toolInfo[id].icon}</span>{t(toolInfo[id].title)}</button>)}</nav>
      <section className="side-tool-panel"><strong>{t(toolInfo[tool].title)}</strong><p>{t(toolInfo[tool].subtitle)}</p>
        {tool === "merge" && <><label className="side-label">{t("新页面插入位置")}<select value={insertPosition} onChange={(event) => setInsertPosition(event.target.value)}><option value="end">{t("文档末尾")}</option><option value="start">{t("文档开头")}</option><option value="selection">{t("选中页面之后")}</option></select></label><button className="button button-primary side-action" onClick={pickAddFiles}>＋ {t("添加 / 合并 PDF")}</button></>}
        {tool === "rotate" && <div className="side-button-grid"><button className="button button-outline" disabled={!selected.length} onClick={() => rotatePages(selected, -90)}>↶ {t("左转 90°")}</button><button className="button button-outline" disabled={!selected.length} onClick={() => rotatePages(selected, 90)}>{t("右转 90°")} ↷</button><button className="button button-soft" disabled={!selected.length} onClick={() => rotatePages(selected, 180)}>{t("选中页旋转 180°")}</button><button className="button button-soft" disabled={!pages.length} onClick={() => rotatePages(pages.map((page) => page.id), 180)}>{t("全部旋转 180°")}</button></div>}
        {tool === "replace" && <><button className="button button-outline side-action" onClick={() => replacementInput.current?.click()}>＋ {t("添加替换来源 PDF")}</button><label className="side-label">{t("替换来源 PDF")}<select value={replacementSource} onChange={(event) => setReplacementSource(event.target.value)}>{sources.map((source) => <option key={source.id} value={source.id}>{source.file.name}</option>)}</select></label><label className="side-label">{t("来源页码")}<input value={replacementPages} onChange={(event) => setReplacementPages(event.target.value)} placeholder="all / 1,3-5" /></label><button className="button button-primary side-action" disabled={!selected.length || !sources.length} onClick={replaceSelected}>{t("替换选中页面")}</button><p className="side-hint">{t("来源页按顺序插入到最早选中位置；原选中页会移除。")}</p></>}
        {tool === "organize" && <><button className="button button-outline side-action" disabled={!selected.length} onClick={() => deletePages(selected)}>{t("删除选中页面")} ({selected.length})</button><p className="side-hint">{t("拖动中央页面缩略图即可重新排序。")}</p></>}
        {tool === "batch" && <><button className="button button-outline side-action" onClick={saveTemplate}>＋ {t("保存当前工作区模板")}</button><div className="side-template-list">{templates.map((template) => <div key={template.id} className="side-template"><button onClick={() => applyTemplate(template)}>{template.name}<small>{template.pages.length} {t("页")}</small></button><button aria-label={t("删除模板")} onClick={() => removeTemplate(template.id)}>×</button></div>)}{!templates.length && <p className="side-hint">{t("保存后的模板可在载入相同 PDF 时重用页面顺序和旋转设置。")}</p>}</div></>}
      </section>
      <div className="sidebar-bottom"><div className="local-badge"><span />{t("本地工作区")}</div><div className="sidebar-privacy"><div className="privacy-icon">◉</div><div><strong>{t("本机处理")}</strong><p>{t("文件只发送到此电脑上的本地服务。")}</p></div></div></div>
    </aside>
    <main className="main-shell unified-main">
      <header className="topbar unified-topbar"><div className="topbar-title"><button className="menu-toggle" aria-label={t("打开导航菜单")} aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}>☰</button><div className="document-title"><strong>{sources[0]?.file.name || t("未命名工作区")}</strong><span>{translateFormat(language, "{count} 页", { count: pages.length })}{dirty ? ` · ${t("未保存更改")}` : ""}</span></div></div><div className="topbar-actions"><button className="button button-outline button-small" disabled={!past.length || busy} onClick={() => void applyHistory("undo")}>↶ {t("撤销")}</button><button className="button button-outline button-small" disabled={!future.length || busy} onClick={() => void applyHistory("redo")}>↷ {t("重做")}</button><button className="button button-outline button-small" disabled={!pages.length || busy || !sources.some((source) => source.handle && pages.some((page) => page.sourceId === source.id))} title={t("使用打开时保留的文件句柄安全覆盖原始 PDF")} onClick={() => void replaceOriginal()}>{t("替换原文件")}</button><button className="button button-primary button-small" disabled={!pages.length || busy} onClick={() => void saveAs()}>{t("另存为")}</button><button className="language-toggle" onClick={() => setLanguage(language === "en" ? "zh" : "en")}>{language === "en" ? "中文" : "EN"}</button></div></header>
      <div className="work-area unified-work-area">
        <div className="workspace-toolbar"><div><span className="eyebrow">{t("文档工作区")}</span><h1>{currentTool.title}</h1><p>{currentTool.subtitle}</p></div><div className="workspace-actions"><button className="button button-outline" onClick={openOriginal}>{t("打开原文件")}</button><button className="button button-primary" onClick={pickAddFiles}>＋ {t("添加更多 PDF")}</button></div></div>
        {pages.length === 0 ? <section className="workspace-empty" onClick={pickAddFiles}><span className="empty-upload-icon">↑</span><h2>{t("将 PDF 拖放到此处")}</h2><p>{t("导入一个或多个 PDF，之后可在同一工作区内编辑所有页面。")}</p><button className="button button-primary" onClick={(event) => { event.stopPropagation(); pickAddFiles(); }}>{t("浏览 PDF 文件")}</button></section> : <section className="panel unified-canvas"><div className="panel-heading"><div><h2>{t("工作区页面")}</h2><p>{t("勾选或 Shift 点击选择页面；拖动卡片调整顺序。所有更改会保留在当前工作区。")}</p></div><div className="selection-actions"><span className="count-pill">{translateFormat(language, "已选 {count} 页 / 共 {total} 页", { count: selected.length, total: pages.length })}</span><button className="button-link" onClick={() => setSelected(pages.map((page) => page.id))}>{t("全选")}</button><button className="button-link" onClick={() => setSelected([])}>{t("清除选择")}</button></div></div><div className="workspace-page-grid">{pages.map((page, index) => { const source = sourceById.get(page.sourceId); return source ? <PageTile key={page.id} source={source} page={page} index={index} selected={selected.includes(page.id)} onSelect={(event) => selectPage(page, index, event)} onRotate={(amount) => rotatePages([page.id], amount)} onDelete={() => deletePages([page.id])} onDragStart={(event) => event.dataTransfer.setData("text/plain", page.id)} onDrop={(event) => { const from = event.dataTransfer.getData("text/plain"); if (from) reorderPage(from, page.id); }} /> : null; })}</div></section>}
        {(busy || status || error) && <div className={`status-card ${error ? "status-error" : ""}`} role="status">{busy && <span className="spinner" />}<div><strong>{error ? t("处理未完成") : status}</strong>{error && <p>{error}</p>}</div></div>}
        <footer className="app-footer"><span>PDF Workbench · {t("本地页面处理")}</span><span>{t("文件不会离开这台电脑")}</span></footer>
      </div>
    </main>
  </div></LanguageContext.Provider>;
}
