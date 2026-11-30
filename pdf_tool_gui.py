"""A small PDF merge and page replacement desktop app.

Requires: python -m pip install pypdf tkinterdnd2
If tkinterdnd2 is unavailable, file selection still works through Browse buttons.
"""

from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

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
        root.geometry("760x600")
        root.minsize(650, 500)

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
        self.replacement_var = tk.StringVar()
        self._file_row(tab, "原 PDF", self.original_var, self._browse_original)
        self._file_row(tab, "替换用 PDF", self.replacement_var, self._browse_replacement)

        page_row = ttk.Frame(tab)
        page_row.pack(fill="x", pady=12)
        ttk.Label(page_row, text="替换页码").pack(side="left")
        self.pages_var = tk.StringVar(value="7")
        page_entry = ttk.Entry(page_row, textvariable=self.pages_var, width=18)
        page_entry.pack(side="left", padx=(12, 8))
        ttk.Label(page_row, text="例如：7 或 7-9（页码从 1 开始）", style="Hint.TLabel").pack(side="left")

        ttk.Label(
            tab,
            text="替换 PDF 的所有页面会放到所选范围的位置，原范围会被移除。\n"
            "如果替换 PDF 页数与原范围不同，后续页面会自动顺延或前移。",
            style="Hint.TLabel",
            justify="left",
        ).pack(anchor="w", pady=(4, 20))
        ttk.Button(tab, text="替换并另存为…", command=self._replace).pack(anchor="e")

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
        path = filedialog.askopenfilename(title="选择替换用 PDF", filetypes=[("PDF 文件", "*.pdf")])
        if path:
            self.replacement_var.set(path)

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
            writer = PdfWriter()
            for path in paths:
                writer.append(self._reader(path))
            with open(output, "wb") as stream:
                writer.write(stream)
            messagebox.showinfo("完成", f"已合并 {len(paths)} 个 PDF：\n{output}", parent=self.root)
        except Exception as exc:
            messagebox.showerror("合并失败", str(exc), parent=self.root)

    def _parse_range(self, value: str):
        value = value.strip()
        if "-" in value:
            parts = value.split("-")
            if len(parts) != 2:
                raise ValueError("页码范围请写成 7-9。")
            start, end = (int(part.strip()) for part in parts)
        else:
            start = end = int(value)
        if start < 1 or end < start:
            raise ValueError("请填写有效的页码或范围，例如 7 或 7-9。")
        return start - 1, end

    def _replace(self) -> None:
        if not self._require_pypdf():
            return
        original_path = self.original_var.get().strip()
        replacement_path = self.replacement_var.get().strip()
        if not original_path or not replacement_path:
            messagebox.showwarning("请选择文件", "请指定原 PDF 和替换用 PDF。", parent=self.root)
            return
        output = filedialog.asksaveasfilename(
            title="替换后的文件保存为", defaultextension=".pdf",
            initialfile="replaced.pdf", filetypes=[("PDF 文件", "*.pdf")],
        )
        if not output:
            return
        try:
            self._check_output_path(output, (original_path, replacement_path))
            start, end = self._parse_range(self.pages_var.get())
            original = self._reader(original_path)
            replacement = self._reader(replacement_path)
            if end > len(original.pages):
                raise ValueError(f"原 PDF 只有 {len(original.pages)} 页，所选范围超出页数。")
            if not replacement.pages:
                raise ValueError("替换用 PDF 没有页面。")

            writer = PdfWriter()
            for index, page in enumerate(original.pages):
                if index == start:
                    for replacement_page in replacement.pages:
                        writer.add_page(replacement_page)
                if not (start <= index < end):
                    writer.add_page(page)
            if original.metadata:
                metadata = {str(k): str(v) for k, v in original.metadata.items() if k and v is not None}
                if metadata:
                    writer.add_metadata(metadata)
            with open(output, "wb") as stream:
                writer.write(stream)
            messagebox.showinfo(
                "完成",
                f"已替换原 PDF 第 {start + 1}–{end} 页，使用了 {len(replacement.pages)} 页。\n{output}",
                parent=self.root,
            )
        except Exception as exc:
            messagebox.showerror("替换失败", str(exc), parent=self.root)


def main() -> None:
    if DND_AVAILABLE:
        root = TkinterDnD.Tk()
    else:
        root = tk.Tk()
    PdfTool(root)
    root.mainloop()


if __name__ == "__main__":
    main()
