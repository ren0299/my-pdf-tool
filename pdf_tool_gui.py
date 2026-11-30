"""A small PDF merge and page replacement desktop app.

Requires: python -m pip install pypdf tkinterdnd2
If tkinterdnd2 is unavailable, file selection still works through Browse buttons.
"""

from pathlib import Path
import json
import math
import queue
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from pdf_operations import merge_pdfs, parse_page_selection, replace_selected_pages, rotate_pdf_pages, save_validated_pdf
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
        self.batch_tab = ttk.Frame(notebook, padding=14)
        self.rotate_tab = ttk.Frame(notebook, padding=14)
        notebook.add(self.merge_tab, text="合并 PDF")
        notebook.add(self.replace_tab, text="替换页面")
        notebook.add(self.batch_tab, text="批量与模板")
        notebook.add(self.rotate_tab, text="旋转页面")

        self._build_merge_tab()
        self._build_replace_tab()
        self._build_batch_tab()
        self._build_rotate_tab()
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

    def _bind_mousewheel(self, widget, canvas) -> None:
        def scroll(event):
            if getattr(event, "num", None) == 4:
                amount = -1
            elif getattr(event, "num", None) == 5:
                amount = 1
            else:
                delta = getattr(event, "delta", 0)
                amount = -int(delta / 120) if abs(delta) >= 120 else (-1 if delta > 0 else 1)
            canvas.yview_scroll(amount, "units")
            return "break"

        widget.bind("<MouseWheel>", scroll)
        widget.bind("<Button-4>", scroll)
        widget.bind("<Button-5>", scroll)

    def _bind_mousewheel_tree(self, widget, canvas) -> None:
        self._bind_mousewheel(widget, canvas)
        for child in widget.winfo_children():
            self._bind_mousewheel_tree(child, canvas)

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
        ttk.Button(source_controls, text="缩略图选择…", command=self._pick_source_thumbnails).pack(side="right")
        ttk.Label(source_controls, text="例如 all 或 1,3,5-7（应用到每个来源）", style="Hint.TLabel").pack(side="left", padx=8)

        page_row = ttk.Frame(tab)
        page_row.pack(fill="x", pady=12)
        ttk.Label(page_row, text="替换页码").pack(side="left")
        self.pages_var = tk.StringVar(value="7")
        page_entry = ttk.Entry(page_row, textvariable=self.pages_var, width=18)
        page_entry.pack(side="left", padx=(12, 8))
        ttk.Button(page_row, text="缩略图选择…", command=self._pick_target_thumbnails).pack(side="right")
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

    def _build_batch_tab(self) -> None:
        tab = self.batch_tab
        ttk.Label(tab, text="对多个原 PDF 重复应用同一套页面替换规则", style="Title.TLabel").pack(anchor="w")
        ttk.Label(tab, text="来源页码和目标页码均为 1 起始。每个文件单独校验；单份失败不会中止后续文件。", style="Hint.TLabel").pack(anchor="w", pady=(4, 10))
        self.batch_originals = tk.Listbox(tab, height=10, selectmode=tk.EXTENDED)
        self.batch_originals.pack(fill="both", expand=True)
        self._enable_drop(self.batch_originals, self._add_batch_originals)
        controls = ttk.Frame(tab)
        controls.pack(fill="x", pady=6)
        ttk.Button(controls, text="添加原 PDF…", command=self._browse_batch_originals).pack(side="left")
        ttk.Button(controls, text="移除所选", command=self._remove_batch_originals).pack(side="left", padx=6)
        ttk.Button(controls, text="清空", command=lambda: self.batch_originals.delete(0, tk.END)).pack(side="left")

        rules = ttk.LabelFrame(tab, text="替换规则", padding=10)
        rules.pack(fill="x", pady=6)
        self.batch_target_var = tk.StringVar(value="7")
        self.batch_source_var = tk.StringVar(value="all")
        ttk.Label(rules, text="目标页码").grid(row=0, column=0, sticky="w", padx=4, pady=4)
        ttk.Entry(rules, textvariable=self.batch_target_var, width=24).grid(row=0, column=1, sticky="w", padx=4, pady=4)
        ttk.Label(rules, text="替换来源页码").grid(row=1, column=0, sticky="w", padx=4, pady=4)
        ttk.Entry(rules, textvariable=self.batch_source_var, width=24).grid(row=1, column=1, sticky="w", padx=4, pady=4)
        ttk.Label(rules, text="来源文件按顺序添加；页码支持 all、1,3,5-7。", style="Hint.TLabel").grid(row=2, column=0, columnspan=2, sticky="w", padx=4, pady=4)
        self.batch_sources = tk.Listbox(rules, height=4, selectmode=tk.EXTENDED)
        self.batch_sources.grid(row=0, column=2, rowspan=3, sticky="nsew", padx=(14, 4), pady=4)
        self._enable_drop(self.batch_sources, self._add_batch_sources)
        source_buttons = ttk.Frame(rules)
        source_buttons.grid(row=0, column=3, rowspan=3, sticky="ns", padx=4)
        ttk.Button(source_buttons, text="添加来源…", command=self._browse_batch_sources).pack(fill="x", pady=2)
        ttk.Button(source_buttons, text="移除所选", command=self._remove_batch_sources).pack(fill="x", pady=2)
        rules.columnconfigure(2, weight=1)

        destination = ttk.Frame(tab)
        destination.pack(fill="x", pady=6)
        self.batch_output_var = tk.StringVar()
        ttk.Label(destination, text="输出文件夹").pack(side="left")
        ttk.Entry(destination, textvariable=self.batch_output_var).pack(side="left", fill="x", expand=True, padx=8)
        ttk.Button(destination, text="选择…", command=self._browse_batch_output).pack(side="right")
        footer = ttk.Frame(tab)
        footer.pack(fill="x", pady=(8, 0))
        ttk.Button(footer, text="保存规则模板…", command=self._save_template).pack(side="left")
        ttk.Button(footer, text="载入规则模板…", command=self._load_template).pack(side="left", padx=6)
        ttk.Button(footer, text="批量替换并校验", command=self._run_batch_replace).pack(side="right")

    def _build_rotate_tab(self) -> None:
        tab = self.rotate_tab
        ttk.Label(tab, text="旋转 PDF 页面", style="Title.TLabel").pack(anchor="w")
        ttk.Label(tab, text="在缩略图上选择页面，逐页旋转或对选中页批量旋转。旋转预览会先显示在缩略图上，保存时生成新 PDF。", style="Hint.TLabel").pack(anchor="w", pady=(4, 10))
        self.rotate_input_var = tk.StringVar()
        self._file_row(tab, "原 PDF", self.rotate_input_var, self._browse_rotate_input)
        browser = ttk.Frame(tab)
        browser.pack(fill="both", expand=True, pady=6)
        self.rotation_info_var = tk.StringVar(value="选择 PDF 后点击“加载页面缩略图”")
        ttk.Label(browser, textvariable=self.rotation_info_var).pack(anchor="w", pady=(2, 6))
        gallery_wrap = ttk.Frame(browser)
        gallery_wrap.pack(fill="both", expand=True)
        self.rotation_canvas = tk.Canvas(gallery_wrap, highlightthickness=0)
        scrollbar = ttk.Scrollbar(gallery_wrap, orient="vertical", command=self.rotation_canvas.yview)
        self.rotation_gallery = ttk.Frame(self.rotation_canvas)
        self.rotation_gallery.bind("<Configure>", lambda _event: self.rotation_canvas.configure(scrollregion=self.rotation_canvas.bbox("all")))
        self.rotation_canvas.create_window((0, 0), window=self.rotation_gallery, anchor="nw")
        self.rotation_canvas.configure(yscrollcommand=scrollbar.set)
        self._bind_mousewheel(self.rotation_canvas, self.rotation_canvas)
        self._bind_mousewheel(self.rotation_gallery, self.rotation_canvas)
        self.rotation_canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")
        nav = ttk.Frame(browser)
        nav.pack(fill="x", pady=5)
        ttk.Button(nav, text="加载页面缩略图", command=self._load_rotation_thumbnails).pack(side="left")
        ttk.Button(nav, text="上一组", command=lambda: self._change_rotation_group(-1)).pack(side="left", padx=(12, 4))
        ttk.Button(nav, text="下一组", command=lambda: self._change_rotation_group(1)).pack(side="left")

        controls = ttk.LabelFrame(tab, text="页面旋转", padding=8)
        controls.pack(fill="x", pady=(2, 0))
        ttk.Button(controls, text="选中页顺时针 90°", command=lambda: self._rotate_selected_visual(90)).pack(side="left")
        ttk.Button(controls, text="选中页逆时针 90°", command=lambda: self._rotate_selected_visual(-90)).pack(side="left", padx=5)
        ttk.Button(controls, text="全部页面顺时针 90°", command=lambda: self._rotate_all_visual(90)).pack(side="left", padx=(12, 5))
        ttk.Button(controls, text="全部页面逆时针 90°", command=lambda: self._rotate_all_visual(-90)).pack(side="left")
        ttk.Button(controls, text="清除待旋转操作", command=self._reset_visual_rotations).pack(side="left", padx=12)
        ttk.Button(controls, text="另存为并校验…", command=self._rotate_pages).pack(side="right")
        self.rotation_selected = set()
        self.rotation_angles = {}
        self.rotation_images = {}
        self.rotation_photo_refs = []
        self.rotation_page_count = 0
        self.rotation_group = 0
        self.rotation_loading = False
        self.rotation_generation = 0
        self.rotation_queue = queue.Queue()
        self.root.after(80, self._poll_rotation_thumbnails)

    def _browse_rotate_input(self) -> None:
        path = filedialog.askopenfilename(title="选择要旋转的 PDF", filetypes=[("PDF 文件", "*.pdf")])
        if path:
            self.rotate_input_var.set(path)
            self._load_rotation_thumbnails()

    def _load_rotation_thumbnails(self) -> None:
        path = self.rotate_input_var.get().strip()
        if not path or not Path(path).is_file():
            messagebox.showwarning("请选择 PDF", "请先选择一个有效的 PDF 文件。", parent=self.root)
            return
        if ImageTk is None:
            messagebox.showerror("缺少依赖", "页面缩略图需要 Pillow 和 pypdfium2。", parent=self.root)
            return
        try:
            page_count = len(self._reader(path).pages)
        except Exception as exc:
            messagebox.showerror("无法读取 PDF", str(exc), parent=self.root)
            return
        if getattr(self, "_active_rotation_path", None) != str(Path(path).resolve()):
            self.rotation_selected.clear()
            self.rotation_angles.clear()
            self._active_rotation_path = str(Path(path).resolve())
        self.rotation_page_count = page_count
        self.rotation_group = 0
        self.rotation_images.clear()
        self.rotation_generation += 1
        self._render_rotation_group(path)

    def _render_rotation_group(self, path: str) -> None:
        if self.rotation_loading:
            self._pending_rotation_path = path
            return
        self._pending_rotation_path = None
        first = self.rotation_group * 24
        last = min(first + 24, self.rotation_page_count)
        self.rotation_loading = True
        generation = self.rotation_generation
        self.rotation_info_var.set(f"正在加载页面 {first + 1}–{last} / {self.rotation_page_count}…")

        def worker():
            try:
                for index in range(first, last):
                    self.rotation_queue.put((generation, "image", index, render_page(path, index + 1, max_width=140)))
                self.rotation_queue.put((generation, "complete", None, None))
            except Exception as exc:
                self.rotation_queue.put((generation, "error", None, str(exc)))
        threading.Thread(target=worker, daemon=True, name="rotation-thumbnails").start()

    def _poll_rotation_thumbnails(self) -> None:
        try:
            while True:
                generation, kind, index, value = self.rotation_queue.get_nowait()
                if generation != self.rotation_generation:
                    if kind in ("complete", "error"):
                        self.rotation_loading = False
                        pending_path = getattr(self, "_pending_rotation_path", None)
                        if pending_path:
                            self._render_rotation_group(pending_path)
                    continue
                if kind == "image":
                    self.rotation_images[index] = value
                    self._redraw_rotation_gallery()
                elif kind == "error":
                    self.rotation_loading = False
                    self.rotation_info_var.set(f"缩略图加载失败：{value}")
                else:
                    self.rotation_loading = False
                    first = self.rotation_group * 24 + 1
                    last = min(first + 23, self.rotation_page_count)
                    self.rotation_info_var.set(f"页面 {first}–{last} / {self.rotation_page_count}；已选 {len(self.rotation_selected)} 页；待旋转 {len(self.rotation_angles)} 页")
        except queue.Empty:
            pass
        self.root.after(80, self._poll_rotation_thumbnails)

    def _redraw_rotation_gallery(self) -> None:
        for child in self.rotation_gallery.winfo_children():
            child.destroy()
        self.rotation_photo_refs = []
        first = self.rotation_group * 24
        for offset, (index, base_image) in enumerate(sorted(self.rotation_images.items())):
            angle = self.rotation_angles.get(index, 0)
            view = base_image.rotate(-angle, expand=True) if angle else base_image
            photo = ImageTk.PhotoImage(view)
            self.rotation_photo_refs.append(photo)
            tile = ttk.LabelFrame(self.rotation_gallery, text=f"第 {index + 1} 页" + (f" · 待旋转 {angle}°" if angle else ""), padding=5)
            tile.grid(row=offset // 4, column=offset % 4, padx=6, pady=6, sticky="n")
            self._bind_mousewheel_tree(tile, self.rotation_canvas)
            page_button = tk.Button(tile, image=photo, relief="sunken" if index in self.rotation_selected else "raised", bd=3 if index in self.rotation_selected else 1, command=lambda number=index: self._toggle_rotation_selection(number))
            page_button.pack()
            actions = ttk.Frame(tile)
            actions.pack(fill="x", pady=(4, 0))
            ttk.Button(actions, text="↶ 单页", width=8, command=lambda number=index: self._apply_visual_rotation([number], -90)).pack(side="left")
            ttk.Button(actions, text="单页 ↷", width=8, command=lambda number=index: self._apply_visual_rotation([number], 90)).pack(side="right")
        self.rotation_canvas.configure(scrollregion=self.rotation_canvas.bbox("all"))

    def _toggle_rotation_selection(self, index: int) -> None:
        if index in self.rotation_selected:
            self.rotation_selected.remove(index)
        else:
            self.rotation_selected.add(index)
        self._redraw_rotation_gallery()
        self.rotation_info_var.set(f"页面 {self.rotation_group * 24 + 1}–{min(self.rotation_group * 24 + 24, self.rotation_page_count)} / {self.rotation_page_count}；已选 {len(self.rotation_selected)} 页；待旋转 {len(self.rotation_angles)} 页")

    def _apply_visual_rotation(self, pages, degrees: int) -> None:
        if not pages:
            return
        for index in pages:
            angle = (self.rotation_angles.get(index, 0) + degrees) % 360
            if angle:
                self.rotation_angles[index] = angle
            else:
                self.rotation_angles.pop(index, None)
        self._redraw_rotation_gallery()
        self.rotation_info_var.set(f"已选 {len(self.rotation_selected)} 页；待旋转 {len(self.rotation_angles)} 页。点击缩略图可选中，单页按钮可独立旋转。")

    def _rotate_selected_visual(self, degrees: int) -> None:
        if not self.rotation_selected:
            messagebox.showinfo("尚未选择页面", "点击页面缩略图选中页面后，再执行批量旋转。", parent=self.root)
            return
        self._apply_visual_rotation(sorted(self.rotation_selected), degrees)

    def _rotate_all_visual(self, degrees: int) -> None:
        if not self.rotation_page_count:
            messagebox.showinfo("尚未加载页面", "先选择 PDF 并加载页面缩略图。", parent=self.root)
            return
        self._apply_visual_rotation(range(self.rotation_page_count), degrees)

    def _change_rotation_group(self, delta: int) -> None:
        target = self.rotation_group + delta
        if self.rotation_loading or not self.rotation_page_count or not (0 <= target < math.ceil(self.rotation_page_count / 24)):
            return
        self.rotation_group = target
        self.rotation_images.clear()
        self.rotation_generation += 1
        self.rotation_canvas.yview_moveto(0)
        self._render_rotation_group(self.rotate_input_var.get().strip())

    def _reset_visual_rotations(self) -> None:
        self.rotation_angles.clear()
        self.rotation_selected.clear()
        self._redraw_rotation_gallery()
        self.rotation_info_var.set("已清除待旋转操作。")

    def _pick_target_thumbnails(self) -> None:
        self._open_thumbnail_picker(self.original_var.get().strip(), self.pages_var.get(), self.pages_var.set)

    def _pick_source_thumbnails(self) -> None:
        paths = self.replacement_list.get(0, tk.END)
        self._open_thumbnail_picker(paths[0] if paths else "", self.source_pages_var.get(), self.source_pages_var.set)

    def _open_thumbnail_picker(self, path: str, initial: str, on_apply) -> None:
        if not path or not Path(path).is_file():
            messagebox.showwarning("请选择 PDF", "请先选择一个有效的 PDF 文件。", parent=self.root)
            return
        if ImageTk is None:
            messagebox.showerror("缺少依赖", "缩略图需要 Pillow 和 pypdfium2。", parent=self.root)
            return
        try:
            page_count = len(self._reader(path).pages)
        except Exception as exc:
            messagebox.showerror("无法读取 PDF", str(exc), parent=self.root)
            return
        try:
            selected = set(parse_page_selection(initial, page_count))
        except Exception:
            selected = set()

        window = tk.Toplevel(self.root)
        window.title(f"页面缩略图：{Path(path).name}")
        window.geometry("820x650")
        image_queue = queue.Queue()
        state = {"group": 0, "selected": selected, "loading": False, "photos": []}
        toolbar = ttk.Frame(window, padding=8)
        toolbar.pack(fill="x")
        info = tk.StringVar()
        ttk.Label(toolbar, textvariable=info).pack(side="left", fill="x", expand=True)
        container = ttk.Frame(window)
        container.pack(fill="both", expand=True)
        canvas = tk.Canvas(container, highlightthickness=0)
        scrollbar = ttk.Scrollbar(container, orient="vertical", command=canvas.yview)
        gallery = ttk.Frame(canvas)
        gallery.bind("<Configure>", lambda _event: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.create_window((0, 0), window=gallery, anchor="nw")
        canvas.configure(yscrollcommand=scrollbar.set)
        self._bind_mousewheel(canvas, canvas)
        self._bind_mousewheel(gallery, canvas)
        canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")
        buttons = {}

        def toggle(index):
            if index in state["selected"]:
                state["selected"].remove(index)
            else:
                state["selected"].add(index)
            buttons[index].configure(relief="sunken" if index in state["selected"] else "raised", text=f"第 {index + 1} 页" + (" ✓" if index in state["selected"] else ""))

        def render_group():
            if state["loading"]:
                return
            state["loading"] = True
            state["photos"].clear()
            buttons.clear()
            for child in gallery.winfo_children():
                child.destroy()
            first = state["group"] * 24
            last = min(first + 24, page_count)
            info.set(f"页面 {first + 1}–{last} / {page_count}；点击缩略图选择")

            def render_worker():
                try:
                    for number in range(first, last):
                        image_queue.put(("image", number, render_page(path, number + 1, max_width=150)))
                    image_queue.put(("complete", None, None))
                except Exception as exc:
                    image_queue.put(("error", None, str(exc)))
            threading.Thread(target=render_worker, daemon=True, name="pdf-thumbnails").start()

        def poll_images():
            try:
                while True:
                    kind, number, value = image_queue.get_nowait()
                    if kind == "image":
                        photo = ImageTk.PhotoImage(value)
                        state["photos"].append(photo)
                        button = tk.Button(gallery, image=photo, compound="top", text=f"第 {number + 1} 页" + (" ✓" if number in state["selected"] else ""), relief="sunken" if number in state["selected"] else "raised", command=lambda i=number: toggle(i))
                        button.grid(row=(number % 24) // 4, column=number % 4, padx=8, pady=8)
                        self._bind_mousewheel(button, canvas)
                        buttons[number] = button
                    elif kind == "error":
                        state["loading"] = False
                        info.set(f"缩略图生成失败：{value}")
                    else:
                        state["loading"] = False
            except queue.Empty:
                pass
            try:
                if window.winfo_exists():
                    window.after(60, poll_images)
            except tk.TclError:
                return

        def change_group(delta):
            target = state["group"] + delta
            if 0 <= target < math.ceil(page_count / 24):
                state["group"] = target
                render_group()

        nav = ttk.Frame(window, padding=8)
        nav.pack(fill="x")
        ttk.Button(nav, text="上一组", command=lambda: change_group(-1)).pack(side="left")
        ttk.Button(nav, text="下一组", command=lambda: change_group(1)).pack(side="left", padx=6)

        def apply_selection():
            pages = sorted(number + 1 for number in state["selected"])
            if not pages:
                messagebox.showwarning("未选择页面", "请至少选择一个页面。", parent=window)
                return
            ranges = []
            first = previous = pages[0]
            for number in pages[1:]:
                if number == previous + 1:
                    previous = number
                    continue
                ranges.append(str(first) if first == previous else f"{first}-{previous}")
                first = previous = number
            ranges.append(str(first) if first == previous else f"{first}-{previous}")
            on_apply(",".join(ranges))
            window.destroy()

        ttk.Button(nav, text="使用所选页面", command=apply_selection).pack(side="right")
        window.after(60, poll_images)
        render_group()

    def _rotate_pages(self) -> None:
        if not self._require_pypdf():
            return
        input_path = self.rotate_input_var.get().strip()
        if not input_path:
            messagebox.showwarning("请选择文件", "请指定要旋转的 PDF。", parent=self.root)
            return
        if not self.rotation_angles:
            messagebox.showinfo("没有待保存的旋转", "请先使用页面缩略图上的单页按钮，或旋转选中页/全部页面。", parent=self.root)
            return
        suggested = f"{Path(input_path).stem}_rotated.pdf"
        output = filedialog.asksaveasfilename(title="旋转后的文件保存为", defaultextension=".pdf", initialfile=suggested, filetypes=[("PDF 文件", "*.pdf")])
        if not output:
            return
        try:
            self._check_output_path(output, [input_path])
        except Exception as exc:
            messagebox.showerror("输出路径无效", str(exc), parent=self.root)
            return
        changes = dict(self.rotation_angles)

        def work(report):
            data, page_count = rotate_pdf_pages(input_path, "all", changes, report)
            saved = save_validated_pdf(data, output, page_count, [input_path])
            report("输出文件已重新打开并通过校验。", 100)
            return saved

        def done(kind, result):
            if kind == "error":
                messagebox.showerror("旋转失败", result, parent=self.root)
            else:
                messagebox.showinfo("旋转完成", f"已应用 {len(changes)} 页的独立旋转设置。\n输出文件已重新打开并通过校验：\n{result}", parent=self.root)

        self._run_background("正在旋转 PDF 页面…", work, done)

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

    def _browse_batch_originals(self) -> None:
        self._add_batch_originals(filedialog.askopenfilenames(title="选择要批量处理的原 PDF", filetypes=[("PDF 文件", "*.pdf")]))

    def _add_batch_originals(self, paths) -> None:
        existing = set(self.batch_originals.get(0, tk.END))
        for path in self._pdf_paths(paths):
            if Path(path).is_file() and path not in existing:
                self.batch_originals.insert(tk.END, path)
                existing.add(path)

    def _remove_batch_originals(self) -> None:
        for index in reversed(self.batch_originals.curselection()):
            self.batch_originals.delete(index)

    def _browse_batch_sources(self) -> None:
        self._add_batch_sources(filedialog.askopenfilenames(title="选择批量替换来源 PDF", filetypes=[("PDF 文件", "*.pdf")]))

    def _add_batch_sources(self, paths) -> None:
        existing = set(self.batch_sources.get(0, tk.END))
        for path in self._pdf_paths(paths):
            if Path(path).is_file() and path not in existing:
                self.batch_sources.insert(tk.END, path)
                existing.add(path)

    def _remove_batch_sources(self) -> None:
        for index in reversed(self.batch_sources.curselection()):
            self.batch_sources.delete(index)

    def _browse_batch_output(self) -> None:
        path = filedialog.askdirectory(title="选择批量输出文件夹")
        if path:
            self.batch_output_var.set(path)

    def _template_data(self):
        sources = list(self.batch_sources.get(0, tk.END))
        if not sources:
            raise ValueError("请至少添加一个替换来源 PDF。")
        target = self.batch_target_var.get().strip()
        source_pages = self.batch_source_var.get().strip()
        parse_page_selection(target)
        parse_page_selection(source_pages) if source_pages.lower() != "all" else None
        return {"version": 1, "target_pages": target, "source_pages": source_pages, "sources": sources}

    def _save_template(self) -> None:
        try:
            template = self._template_data()
        except Exception as exc:
            messagebox.showerror("无法保存模板", str(exc), parent=self.root)
            return
        path = filedialog.asksaveasfilename(title="保存替换规则模板", defaultextension=".json", initialfile="pdf-replacement-template.json", filetypes=[("JSON 模板", "*.json")])
        if not path:
            return
        try:
            Path(path).write_text(json.dumps(template, ensure_ascii=False, indent=2), encoding="utf-8")
            messagebox.showinfo("模板已保存", f"已保存处理规则和来源文件路径：\n{path}", parent=self.root)
        except OSError as exc:
            messagebox.showerror("保存失败", str(exc), parent=self.root)

    def _load_template(self) -> None:
        path = filedialog.askopenfilename(title="载入替换规则模板", filetypes=[("JSON 模板", "*.json")])
        if not path:
            return
        try:
            template = json.loads(Path(path).read_text(encoding="utf-8"))
            if template.get("version") != 1 or not isinstance(template.get("sources"), list):
                raise ValueError("模板格式或版本不受支持。")
            parse_page_selection(str(template["target_pages"]))
            source_pages = str(template["source_pages"])
            if source_pages.lower() != "all":
                parse_page_selection(source_pages)
            if not template["sources"] or not all(isinstance(item, str) for item in template["sources"]):
                raise ValueError("模板缺少有效的来源 PDF 路径。")
            self.batch_target_var.set(str(template["target_pages"]))
            self.batch_source_var.set(source_pages)
            self.batch_sources.delete(0, tk.END)
            for source in template["sources"]:
                self.batch_sources.insert(tk.END, source)
        except (OSError, json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
            messagebox.showerror("载入模板失败", str(exc), parent=self.root)

    def _run_batch_replace(self) -> None:
        if not self._require_pypdf():
            return
        originals = list(self.batch_originals.get(0, tk.END))
        if not originals:
            messagebox.showwarning("请选择文件", "请添加至少一个原 PDF。", parent=self.root)
            return
        try:
            template = self._template_data()
            output_dir = Path(self.batch_output_var.get().strip()).expanduser().resolve()
            if not output_dir.is_dir():
                raise ValueError("请选择一个已存在的输出文件夹。")
            all_inputs = {Path(path).resolve() for path in originals + template["sources"]}
            outputs = []
            counts = {}
            for original in originals:
                stem = Path(original).stem
                counts[stem.lower()] = counts.get(stem.lower(), 0) + 1
                suffix = f"_{counts[stem.lower()]}" if counts[stem.lower()] > 1 else ""
                output = output_dir / f"{stem}{suffix}_replaced.pdf"
                if output.resolve() in all_inputs:
                    raise ValueError(f"输出文件会覆盖输入 PDF，请更换输出文件夹：\n{output}")
                outputs.append(output)
        except Exception as exc:
            messagebox.showerror("批量设置无效", str(exc), parent=self.root)
            return

        def work(report):
            successes, failures = [], []
            total = len(originals)
            for index, (original, output) in enumerate(zip(originals, outputs), start=1):
                def inner_progress(message, percent):
                    overall = int(((index - 1) + percent / 100) * 95 / total)
                    report(f"文件 {index}/{total}：{message}", overall)
                try:
                    data, pages, replacements = replace_selected_pages(
                        original, [(source, template["source_pages"]) for source in template["sources"]],
                        template["target_pages"], inner_progress,
                    )
                    saved = save_validated_pdf(data, output, pages, [original, *template["sources"]])
                    successes.append((str(saved), pages, replacements))
                except Exception as exc:
                    failures.append((original, str(exc)))
                report(f"已处理 {index}/{total} 个文件", int(index * 100 / total))
            return successes, failures

        def done(kind, result):
            if kind == "error":
                messagebox.showerror("批量处理失败", result, parent=self.root)
                return
            successes, failures = result
            lines = [f"成功：{len(successes)}，失败：{len(failures)}"]
            lines.extend(f"✓ {path}（{pages} 页；插入 {count} 页）" for path, pages, count in successes)
            lines.extend(f"✗ {path}\n  {error}" for path, error in failures)
            messagebox.showinfo("批量处理完成", "\n".join(lines), parent=self.root)

        self._run_background("正在批量处理 PDF…", work, done)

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


