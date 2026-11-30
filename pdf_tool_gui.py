"""A small PDF merge and page replacement desktop app.

Requires: python -m pip install pypdf tkinterdnd2
If tkinterdnd2 is unavailable, file selection still works through Browse buttons.
"""

from pathlib import Path
import queue
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from pdf_operations import merge_pdfs, parse_page_selection, replace_selected_pages, save_validated_pdf
from pdf_preview import render_page

try:
    from PIL import ImageTk
except ImportError:
    ImageTk = None

try:
    from tkinterdnd2 import DND_FILES, TkinterDnD

    DND_AVAILABLE = True
except ImportError:
    DND_FILES = None
    TkinterDnD = None
    DND_AVAILABLE = False

try:
    from pypdf import PdfReader, PdfWriter
except ImportError:
    PdfReader = PdfWriter = None


class PdfTool:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        root.title("PDF 合并与页面替换")
        root.geometry("1024x760")
        root.minsize(820, 640)

        style = ttk.Style(root)
        style.configure("Hint.TLabel", foreground="#555555")
        style.configure("Title.TLabel", font=("Microsoft YaHei UI", 11, "bold"))

        if PdfReader is None:
            messagebox.showerror(
                "缺少依赖",
                "需要先安装 pypdf：\n\npython -m pip install pypdf",
                parent=root,
            )

        notebook = ttk.Notebook(root)
        notebook.pack(fill="both", expand=True, padx=14, pady=14)
        self.merge_tab = ttk.Frame(notebook, padding=14)
        self.replace_tab = ttk.Frame(notebook, padding=14)
        notebook.add(self.merge_tab, text="合并 PDF")
        notebook.add(self.replace_tab, text="替换页面")

        self._build_merge_tab()
        self._build_replace_tab()
        self._build_processing_status()

    def _build_processing_status(self) -> None:
        self._events = queue.Queue()
        self._busy = False
        bar = ttk.Frame(self.root, padding=(14, 0, 14, 10))
        bar.pack(fill="x")
        self.status_var = tk.StringVar(value="就绪")
        ttk.Label(bar, textvariable=self.status_var).pack(side="left", fill="x", expand=True)
        self.progress = ttk.Progressbar(bar, mode="determinate", maximum=100, length=220)
        self.progress.pack(side="right")

    def _run_background(self, title: str, work, done) -> None:
        if self._busy:
            return
        self._busy = True
        self.progress["value"] = 0
        self.status_var.set(title)

        def report(message: str, percent: int) -> None:
            self._events.put(("progress", message, percent))

        def worker() -> None:
            try:
                result = work(report)
                self._events.put(("done", result, None))
            except Exception as exc:
                self._events.put(("error", str(exc), None))

        threading.Thread(target=worker, daemon=True, name="pdf-processing").start()

        def poll() -> None:
            try:
                while True:
                    kind, value, percent = self._events.get_nowait()
                    if kind == "progress":
                        self.status_var.set(value)
                        self.progress["value"] = percent
                    else:
                        self._busy = False
                        self.progress["value"] = 100 if kind == "done" else 0
                        self.status_var.set("处理完成" if kind == "done" else "处理失败")
                        done(kind, value)
            except queue.Empty:
                pass
            if self._busy:
                self.root.after(100, poll)

        self.root.after(100, poll)

    def _build_merge_tab(self) -> None:
        tab = self.merge_tab
        ttk.Label(tab, text="把 PDF 按列表顺序合并", style="Title.TLabel").pack(anchor="w")
        self.merge_list = tk.Listbox(tab, height=15, selectmode=tk.EXTENDED)
        self.merge_list.pack(fill="both", expand=True, pady=(10, 6))
        self._enable_drop(self.merge_list, self._add_merge_paths)
        ttk.Label(
            tab,
            text="可拖入多个 PDF。用右侧按钮调整顺序；也可以点击“添加文件”。",
            style="Hint.TLabel",
        ).pack(anchor="w", pady=(0, 10))

        controls = ttk.Frame(tab)
        controls.pack(fill="x")
        ttk.Button(controls, text="添加文件…", command=self._browse_merge).pack(side="left")
        ttk.Button(controls, text="移除所选", command=self._remove_merge).pack(side="left", padx=6)
        ttk.Button(controls, text="上移", command=lambda: self._move_merge(-1)).pack(side="left")
        ttk.Button(controls, text="下移", command=lambda: self._move_merge(1)).pack(side="left", padx=6)
        ttk.Button(controls, text="清空", command=lambda: self.merge_list.delete(0, tk.END)).pack(side="left")
        ttk.Button(controls, text="合并并另存为…", command=self._merge).pack(side="right")

    def _build_replace_tab(self) -> None:
        tab = self.replace_tab
        ttk.Label(tab, text="选择原 PDF、替换内容和要替换的页码", style="Title.TLabel").pack(anchor="w", pady=(0, 12))

        self.original_var = tk.StringVar()
        self._file_row(tab, "原 PDF", self.original_var, self._browse_original)
        source_box = ttk.LabelFrame(tab, text="替换来源 PDF（按列表顺序）", padding=8)
        source_box.pack(fill="x", pady=5)
        self.replacement_list = tk.Listbox(source_box, height=4, selectmode=tk.EXTENDED)
        self.replacement_list.pack(fill="x", expand=True)
        self._enable_drop(self.replacement_list, self._add_replacement_paths)
        source_controls = ttk.Frame(source_box)
        source_controls.pack(fill="x", pady=(6, 0))
        ttk.Button(source_controls, text="添加来源…", command=self._browse_replacement).pack(side="left")
        ttk.Button(source_controls, text="移除所选", command=self._remove_replacement).pack(side="left", padx=6)
        self.source_pages_var = tk.StringVar(value="all")
        ttk.Label(source_controls, text="各来源页码").pack(side="left", padx=(16, 4))
        ttk.Entry(source_controls, textvariable=self.source_pages_var, width=18).pack(side="left")
        ttk.Label(source_controls, text="例如 all 或 1,3,5-7（应用到每个来源）", style="Hint.TLabel").pack(side="left", padx=8)

        page_row = ttk.Frame(tab)
        page_row.pack(fill="x", pady=12)
        ttk.Label(page_row, text="替换页码").pack(side="left")
        self.pages_var = tk.StringVar(value="7")
        page_entry = ttk.Entry(page_row, textvariable=self.pages_var, width=18)
        page_entry.pack(side="left", padx=(12, 8))
        ttk.Label(page_row, text="例如：7、2,5,8-10（页码从 1 开始）", style="Hint.TLabel").pack(side="left")

        ttk.Label(
            tab,
            text="目标页可不连续；所选目标页会移除，替换来源按列表顺序、页码顺序插入到最早目标页的位置。\n"
            "来源页码应用到每个来源 PDF；页数不同时，后续页面会自动顺延或前移。",
            style="Hint.TLabel",
            justify="left",
        ).pack(anchor="w", pady=(4, 20))
        actions = ttk.Frame(tab)
        actions.pack(fill="x", pady=(0, 8))
        ttk.Button(actions, text="预览替换效果", command=self._preview_replacement).pack(side="left")
        ttk.Button(actions, text="替换并另存为…", command=self._replace).pack(side="right")

        previews = ttk.Frame(tab)
        previews.pack(fill="both", expand=True)
        self.before_preview = ttk.LabelFrame(previews, text="替换前（原 PDF）", padding=6)
        self.after_preview = ttk.LabelFrame(previews, text="替换后（结果 PDF）", padding=6)
        self.before_preview.pack(side="left", fill="both", expand=True, padx=(0, 5))
        self.after_preview.pack(side="left", fill="both", expand=True, padx=(5, 0))
        self.before_image = ttk.Label(self.before_preview, text="选择文件后点击“预览替换效果”")
        self.after_image = ttk.Label(self.after_preview, text="预览将在此显示")
        self.before_image.pack(fill="both", expand=True)
        self.after_image.pack(fill="both", expand=True)
        self._preview_photo_refs = []

    def _file_row(self, parent: ttk.Frame, label: str, variable: tk.StringVar, command) -> None:
        row = ttk.Frame(parent)
        row.pack(fill="x", pady=6)
        ttk.Label(row, text=label, width=12).pack(side="left")
        entry = ttk.Entry(row, textvariable=variable)
        entry.pack(side="left", fill="x", expand=True, padx=8)
        ttk.Button(row, text="浏览…", command=command).pack(side="right")
        self._enable_drop(entry, lambda paths: variable.set(paths[0]) if paths else None)

    def _enable_drop(self, widget, callback) -> None:
        if DND_AVAILABLE:
            widget.drop_target_register(DND_FILES)
            widget.dnd_bind("<<Drop>>", lambda event: callback(list(self.root.tk.splitlist(event.data))))

    def _pdf_paths(self, paths):
        return [str(Path(p).expanduser()) for p in paths if Path(p).suffix.lower() == ".pdf"]

    def _add_merge_paths(self, paths) -> None:
        for path in self._pdf_paths(paths):
            if Path(path).is_file() and path not in self.merge_list.get(0, tk.END):
                self.merge_list.insert(tk.END, path)

    def _browse_merge(self) -> None:
        paths = filedialog.askopenfilenames(title="选择要合并的 PDF", filetypes=[("PDF 文件", "*.pdf")])
        self._add_merge_paths(paths)

    def _remove_merge(self) -> None:
        for index in reversed(self.merge_list.curselection()):
            self.merge_list.delete(index)

    def _move_merge(self, direction: int) -> None:
        selected = list(self.merge_list.curselection())
        if not selected:
            return
        indexes = selected if direction < 0 else list(reversed(selected))
        for index in indexes:
            target = index + direction
            if 0 <= target < self.merge_list.size() and target not in selected:
                item = self.merge_list.get(index)
                self.merge_list.delete(index)
                self.merge_list.insert(target, item)
        self.merge_list.selection_clear(0, tk.END)
        for index in (i + direction for i in selected):
            if 0 <= index < self.merge_list.size():
                self.merge_list.selection_set(index)

    def _browse_original(self) -> None:
        path = filedialog.askopenfilename(title="选择原 PDF", filetypes=[("PDF 文件", "*.pdf")])
        if path:
            self.original_var.set(path)

    def _browse_replacement(self) -> None:
        paths = filedialog.askopenfilenames(title="选择替换来源 PDF（可多选）", filetypes=[("PDF 文件", "*.pdf")])
        self._add_replacement_paths(paths)

    def _add_replacement_paths(self, paths) -> None:
        existing = set(self.replacement_list.get(0, tk.END))
        for path in self._pdf_paths(paths):
            if Path(path).is_file() and path not in existing:
                self.replacement_list.insert(tk.END, path)
                existing.add(path)

    def _remove_replacement(self) -> None:
        for index in reversed(self.replacement_list.curselection()):
            self.replacement_list.delete(index)

    def _require_pypdf(self) -> bool:
        if PdfReader is None:
            messagebox.showerror("缺少依赖", "请运行：python -m pip install pypdf", parent=self.root)
            return False
        return True

    def _reader(self, path: str):
        reader = PdfReader(path)
        if reader.is_encrypted:
            raise ValueError(f"PDF 已加密，暂不支持：\n{path}")
        return reader

    def _check_output_path(self, output: str, inputs) -> None:
        output_path = Path(output).resolve()
        if any(output_path == Path(path).resolve() for path in inputs):
            raise ValueError("输出文件不能覆盖输入 PDF，请选择另一个文件名。")

    def _merge(self) -> None:
        if not self._require_pypdf():
            return
        paths = list(self.merge_list.get(0, tk.END))
        if len(paths) < 2:
            messagebox.showwarning("需要更多文件", "请至少添加两个 PDF。", parent=self.root)
            return
        output = filedialog.asksaveasfilename(
            title="合并后的文件保存为", defaultextension=".pdf",
            initialfile="merged.pdf", filetypes=[("PDF 文件", "*.pdf")],
        )
        if not output:
            return
        try:
            self._check_output_path(output, paths)
        except Exception as exc:
            messagebox.showerror("合并失败", str(exc), parent=self.root)
            return

        def work(report):
            data, page_count = merge_pdfs(paths, report)
            saved_path = save_validated_pdf(data, output, page_count, paths)
            report("输出文件已重新打开并通过校验。", 100)
            return page_count, saved_path

        def done(kind, result):
            if kind == "error":
                messagebox.showerror("合并失败", result, parent=self.root)
            else:
                page_count, saved_path = result
                messagebox.showinfo("完成", f"已合并 {len(paths)} 个 PDF，共 {page_count} 页。\n输出文件已重新打开并通过校验：\n{saved_path}", parent=self.root)

        self._run_background("正在合并 PDF…", work, done)

    def _page_selections(self):
        return parse_page_selection(self.pages_var.get())

    def _replacement_sources(self):
        paths = list(self.replacement_list.get(0, tk.END))
        if not paths:
            raise ValueError("请至少添加一个替换来源 PDF。")
        expression = self.source_pages_var.get().strip()
        return [(path, expression) for path in paths]

    def _replace(self) -> None:
        if not self._require_pypdf():
            return
        original_path = self.original_var.get().strip()
        if not original_path:
            messagebox.showwarning("请选择文件", "请指定原 PDF。", parent=self.root)
            return
        try:
            sources = self._replacement_sources()
            target_expression = self.pages_var.get().strip()
            self._page_selections()
        except Exception as exc:
            messagebox.showwarning("页码或来源无效", str(exc), parent=self.root)
            return
        output = filedialog.asksaveasfilename(
            title="替换后的文件保存为", defaultextension=".pdf",
            initialfile="replaced.pdf", filetypes=[("PDF 文件", "*.pdf")],
        )
        if not output:
            return
        try:
            self._check_output_path(output, (original_path, *(path for path, _ in sources)))
        except Exception as exc:
            messagebox.showerror("替换失败", str(exc), parent=self.root)
            return

        def work(report):
            data, page_count, replacement_count = replace_selected_pages(
                original_path, sources, target_expression, report
            )
            saved_path = save_validated_pdf(
                data, output, page_count, (original_path, *(path for path, _ in sources))
            )
            report("输出文件已重新打开并通过校验。", 100)
            return page_count, replacement_count, saved_path

        def done(kind, result):
            if kind == "error":
                messagebox.showerror("替换失败", result, parent=self.root)
            else:
                page_count, replacement_count, saved_path = result
                messagebox.showinfo("完成", f"已替换原 PDF 的 {target_expression} 页，共使用 {replacement_count} 个来源页。\n输出文件共 {page_count} 页，已重新打开并通过校验：\n{saved_path}", parent=self.root)

        self._run_background("正在替换页面…", work, done)

    def _preview_replacement(self) -> None:
        if not self._require_pypdf():
            return
        if ImageTk is None:
            messagebox.showerror("缺少依赖", "页面预览需要 Pillow 和 pypdfium2：\npython -m pip install Pillow pypdfium2", parent=self.root)
            return
        original_path = self.original_var.get().strip()
        if not original_path:
            messagebox.showwarning("请选择文件", "请先指定原 PDF。", parent=self.root)
            return
        try:
            sources = self._replacement_sources()
            targets = self._page_selections()
            target_expression = self.pages_var.get().strip()
        except Exception as exc:
            messagebox.showerror("预览失败", str(exc), parent=self.root)
            return

        def work(report):
            report("正在生成预览 PDF…", 15)
            data, _, _ = replace_selected_pages(original_path, sources, target_expression, report)
            report("正在渲染替换前页面…", 92)
            before = render_page(original_path, targets[0] + 1)
            report("正在渲染替换后页面…", 97)
            after = render_page(data, targets[0] + 1)
            return before, after

        def done(kind, result):
            if kind == "error":
                messagebox.showerror("预览失败", result, parent=self.root)
                return
            self._preview_photo_refs = [ImageTk.PhotoImage(image) for image in result]
            self.before_image.configure(image=self._preview_photo_refs[0], text="")
            self.after_image.configure(image=self._preview_photo_refs[1], text="")

        self._run_background("正在生成替换预览…", work, done)


def main() -> None:
    if DND_AVAILABLE:
        root = TkinterDnD.Tk()
    else:
        root = tk.Tk()
    PdfTool(root)
    root.mainloop()


if __name__ == "__main__":
    main()
