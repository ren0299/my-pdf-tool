"""PDF assembly and output validation helpers for the desktop app."""

from __future__ import annotations

import base64
import copy
from io import BytesIO
import os
from pathlib import Path
import re
import tempfile
from typing import Callable, Iterable
import zlib

from PIL import Image

try:
    from pypdf import PdfReader, PdfWriter
    from pypdf._page import PageObject
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, NameObject, NumberObject, TextStringObject
except ImportError:
    PdfReader = PdfWriter = None
    ArrayObject = None


ProgressCallback = Callable[[str, int], None]


def _require_pypdf() -> None:
    if PdfReader is None or PdfWriter is None:
        raise RuntimeError("缺少 pypdf，请运行：python -m pip install pypdf")


def open_pdf(path: str | Path):
    _require_pypdf()
    path = Path(path)
    if not path.is_file():
        raise FileNotFoundError(f"找不到 PDF 文件：\n{path}")
    reader = PdfReader(str(path), strict=True)
    return _unlock_pdf_reader(reader, str(path))


def _unlock_pdf_reader(reader, label: str = "PDF"):
    """Unlock permission-encrypted PDFs that have an empty open password."""
    if reader.is_encrypted:
        try:
            unlocked = reader.decrypt("")
        except Exception as exc:
            raise ValueError(
                f"{label} 需要打开密码。请先在 PDF 阅读器中解锁并另存为副本，再重新导入。"
            ) from exc
        if not unlocked:
            raise ValueError(
                f"{label} 需要打开密码。请先在 PDF 阅读器中解锁并另存为副本，再重新导入。"
            )
    return reader


def _copy_metadata(writer, reader) -> None:
    if not reader.metadata:
        return
    metadata = {
        str(key): str(value)
        for key, value in reader.metadata.items()
        if key and value is not None
    }
    if metadata:
        writer.add_metadata(metadata)


def _to_bytes(writer) -> bytes:
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def validate_pdf_bytes(data: bytes, expected_pages: int) -> None:
    """Reopen generated PDF bytes and verify the structure and expected pages."""
    _require_pypdf()
    reader = PdfReader(BytesIO(data), strict=True)
    if reader.is_encrypted:
        raise ValueError("生成的 PDF 意外处于加密状态，未保存输出文件。")
    actual_pages = len(reader.pages)
    if actual_pages != expected_pages:
        raise ValueError(
            f"输出 PDF 页数校验失败：预期 {expected_pages} 页，实际为 {actual_pages} 页。"
        )
    for page_number, page in enumerate(reader.pages, start=1):
        width = float(page.mediabox.width)
        height = float(page.mediabox.height)
        if width <= 0 or height <= 0:
            raise ValueError(f"输出 PDF 第 {page_number} 页的页面尺寸无效。")
        page.get_contents()


def validate_pdf_file(path: str | Path, expected_pages: int) -> None:
    """Reopen a temporary or final PDF file and validate its page tree."""
    _require_pypdf()
    reader = PdfReader(str(path), strict=True)
    if reader.is_encrypted:
        raise ValueError("输出 PDF 意外处于加密状态。")
    actual_pages = len(reader.pages)
    if actual_pages != expected_pages:
        raise ValueError(
            f"输出 PDF 页数校验失败：预期 {expected_pages} 页，实际为 {actual_pages} 页。"
        )
    for page_number, page in enumerate(reader.pages, start=1):
        width = float(page.mediabox.width)
        height = float(page.mediabox.height)
        if width <= 0 or height <= 0:
            raise ValueError(f"输出 PDF 第 {page_number} 页的页面尺寸无效。")
        page.get_contents()


def _merge_png_overlay(writer, page, data: str) -> None:
    """Merge a transparent PNG layer onto a PDF page as an alpha-masked image."""
    encoded = data.split(",", 1)[1] if "," in data else data
    rgba = Image.open(BytesIO(base64.b64decode(encoded, validate=True))).convert("RGBA")
    rgb = rgba.convert("RGB")
    alpha = rgba.getchannel("A")
    width, height = rgba.size

    mask = DecodedStreamObject()
    mask.set_data(zlib.compress(alpha.tobytes()))
    mask.update({
        NameObject("/Type"): NameObject("/XObject"),
        NameObject("/Subtype"): NameObject("/Image"),
        NameObject("/Width"): NumberObject(width),
        NameObject("/Height"): NumberObject(height),
        NameObject("/ColorSpace"): NameObject("/DeviceGray"),
        NameObject("/BitsPerComponent"): NumberObject(8),
        NameObject("/Filter"): NameObject("/FlateDecode"),
    })
    image = DecodedStreamObject()
    image.set_data(zlib.compress(rgb.tobytes()))
    image.update({
        NameObject("/Type"): NameObject("/XObject"),
        NameObject("/Subtype"): NameObject("/Image"),
        NameObject("/Width"): NumberObject(width),
        NameObject("/Height"): NumberObject(height),
        NameObject("/ColorSpace"): NameObject("/DeviceRGB"),
        NameObject("/BitsPerComponent"): NumberObject(8),
        NameObject("/Filter"): NameObject("/FlateDecode"),
        NameObject("/SMask"): writer._add_object(mask),
    })

    page_width = float(page.mediabox.width)
    page_height = float(page.mediabox.height)
    overlay_page = PageObject.create_blank_page(None, page_width, page_height)
    xobjects = DictionaryObject({NameObject("/OverlayImage"): writer._add_object(image)})
    overlay_page[NameObject("/Resources")] = DictionaryObject({NameObject("/XObject"): xobjects})
    content = DecodedStreamObject()
    content.set_data(f"q {page_width} 0 0 {page_height} 0 0 cm /OverlayImage Do Q".encode("ascii"))
    overlay_page[NameObject("/Contents")] = writer._add_object(content)
    page.merge_page(overlay_page)


def _ensure_checkbox_off_appearance(writer, widget, rect) -> None:
    appearance = widget.get("/AP")
    appearance = appearance.get_object() if appearance is not None and hasattr(appearance, "get_object") else appearance
    normal = appearance.get("/N") if appearance else None
    normal = normal.get_object() if normal is not None and hasattr(normal, "get_object") else normal
    if normal is None or "/Off" in {str(key) for key in normal.keys()}:
        return
    width = max(1.0, float(rect[2]) - float(rect[0])) if rect else 10.0
    height = max(1.0, float(rect[3]) - float(rect[1])) if rect else 10.0
    border = min(width, height) * .07
    off_appearance = DecodedStreamObject()
    off_appearance.update({
        NameObject("/Type"): NameObject("/XObject"),
        NameObject("/Subtype"): NameObject("/Form"),
        NameObject("/FormType"): NumberObject(1),
        NameObject("/BBox"): ArrayObject([NumberObject(0), NumberObject(0), NumberObject(round(width)), NumberObject(round(height))]),
        NameObject("/Resources"): DictionaryObject(),
    })
    off_appearance.set_data(
        f"q 1 1 1 rg 0 0 {width:.3f} {height:.3f} re f 0 0 0 RG {border:.3f} w {border / 2:.3f} {border / 2:.3f} {max(0, width - border):.3f} {max(0, height - border):.3f} re S Q".encode("ascii")
    )
    normal[NameObject("/Off")] = writer._add_object(off_appearance)


def _apply_checkbox_edits(writer, page, checkbox_edits: Iterable[object]) -> None:
    """Update native AcroForm checkbox appearance and field values in place."""
    edits = [edit for edit in checkbox_edits if isinstance(edit, dict)]
    annotations = page.get("/Annots")
    if not edits or not annotations:
        return
    parsed = []
    for edit in edits:
        rect = edit.get("rect")
        try:
            target_rect = tuple(float(value) for value in rect) if isinstance(rect, (list, tuple)) and len(rect) == 4 else None
        except (TypeError, ValueError):
            target_rect = None
        parsed.append((str(edit.get("name", "")), target_rect, bool(edit.get("checked")), str(edit.get("onValueName", "")).lstrip("/"), str(edit.get("color", ""))))
    grouped_values: dict[object, tuple[object, NameObject | None]] = {}
    for reference in annotations:
        widget = reference.get_object()
        if str(widget.get("/Subtype", "")) != "/Widget":
            continue
        parts = []
        current = widget
        visited = set()
        while current is not None and id(current) not in visited:
            visited.add(id(current))
            field_name = current.get("/T")
            if field_name:
                parts.append(str(field_name))
            parent = current.get("/Parent")
            current = parent.get_object() if parent is not None and hasattr(parent, "get_object") else parent
        full_name = ".".join(reversed(parts))
        widget_rect = widget.get("/Rect")
        actual_rect = tuple(float(value) for value in widget_rect) if widget_rect and len(widget_rect) == 4 else None
        matched = next((edit for edit in parsed if edit[1] and actual_rect and all(abs(a - b) <= 0.25 for a, b in zip(actual_rect, edit[1]))), None)
        if matched is None:
            matched = next((edit for edit in parsed if not edit[1] and edit[0] and edit[0] in {full_name, parts[0] if parts else ""}), None)
        if matched is None:
            continue
        name, rect, checked, requested_on_value, color = matched
        appearance = widget.get("/AP")
        appearance = appearance.get_object() if appearance is not None and hasattr(appearance, "get_object") else appearance
        normal = appearance.get("/N") if appearance else None
        normal = normal.get_object() if normal is not None and hasattr(normal, "get_object") else normal
        available_states = [str(key).lstrip("/") for key in normal.keys()] if hasattr(normal, "keys") else []
        on_value = requested_on_value if requested_on_value in available_states else next((state for state in available_states if state != "Off"), requested_on_value or "Yes")
        state = NameObject(f"/{on_value}" if checked else "/Off")
        _ensure_checkbox_off_appearance(writer, widget, actual_rect)
        widget[NameObject("/AS")] = state
        if checked and color.startswith("#") and len(color) == 7 and normal is not None and on_value in available_states:
            try:
                rgb = tuple(int(color[index:index + 2], 16) / 255 for index in (1, 3, 5))
                widget_width = max(1.0, float(actual_rect[2]) - float(actual_rect[0])) if actual_rect else 10.0
                widget_height = max(1.0, float(actual_rect[3]) - float(actual_rect[1])) if actual_rect else 10.0
                line_width = min(widget_width, widget_height) * 0.13
                mark = DecodedStreamObject()
                mark.update({
                    NameObject("/Type"): NameObject("/XObject"),
                    NameObject("/Subtype"): NameObject("/Form"),
                    NameObject("/FormType"): NumberObject(1),
                    NameObject("/BBox"): ArrayObject([NumberObject(0), NumberObject(0), NumberObject(round(widget_width)), NumberObject(round(widget_height))]),
                    NameObject("/Resources"): DictionaryObject(),
                })
                path = (
                    f"q {rgb[0]:.4f} {rgb[1]:.4f} {rgb[2]:.4f} RG {line_width:.3f} w 1 J 1 j "
                    f"{widget_width * .13:.3f} {widget_height * .48:.3f} m "
                    f"{widget_width * .39:.3f} {widget_height * .22:.3f} l "
                    f"{widget_width * .88:.3f} {widget_height * .84:.3f} l S Q"
                )
                mark.set_data(path.encode("ascii"))
                normal[NameObject(f"/{on_value}")] = writer._add_object(mark)
            except (TypeError, ValueError):
                pass
        identity, field = _field_identity(widget)
        prior = grouped_values.get(identity)
        if prior is None or checked:
            grouped_values[identity] = (field, state if checked else None)
    for identity, (field, selected_state) in grouped_values.items():
        selected_state = selected_state or NameObject("/Off")
        field[NameObject("/V")] = selected_state
        for output_page in writer.pages:
            for reference in output_page.get("/Annots", []):
                candidate = reference.get_object()
                if str(candidate.get("/Subtype", "")) != "/Widget" or _field_identity(candidate)[0] != identity:
                    continue
                candidate_rect = candidate.get("/Rect")
                candidate_rect = tuple(float(value) for value in candidate_rect) if candidate_rect and len(candidate_rect) == 4 else None
                _ensure_checkbox_off_appearance(writer, candidate, candidate_rect)
                candidate_appearance = candidate.get("/AP")
                candidate_appearance = candidate_appearance.get_object() if hasattr(candidate_appearance, "get_object") else candidate_appearance
                candidate_normal = candidate_appearance.get("/N") if candidate_appearance else None
                candidate_normal = candidate_normal.get_object() if hasattr(candidate_normal, "get_object") else candidate_normal
                candidate_on_values = [str(key) for key in candidate_normal.keys() if str(key) != "/Off"] if hasattr(candidate_normal, "keys") else []
                candidate[NameObject("/AS")] = next((NameObject(value) for value in candidate_on_values if value == str(selected_state)), NameObject("/Off"))


def _inherited_widget_value(widget, key: str):
    current = widget
    visited = set()
    while current is not None and id(current) not in visited:
        visited.add(id(current))
        value = current.get(key)
        if value is not None:
            return value
        parent = current.get("/Parent")
        current = parent.get_object() if parent is not None and hasattr(parent, "get_object") else parent
    return None


def _qualified_widget_name(widget) -> str:
    parts = []
    current = widget
    visited = set()
    while current is not None and id(current) not in visited:
        visited.add(id(current))
        name = current.get("/T")
        if name:
            parts.append(str(name))
        parent = current.get("/Parent")
        current = parent.get_object() if parent is not None and hasattr(parent, "get_object") else parent
    return ".".join(reversed(parts))


def _field_identity(widget):
    """Identify a logical field by its indirect field-tree object, not its display name."""
    current = widget
    named_field = widget
    field = None
    visited = set()
    while current is not None and id(current) not in visited:
        visited.add(id(current))
        if current.get("/FT") is not None:
            field = current
            break
        if current.get("/T") is not None:
            named_field = current
        parent = current.get("/Parent")
        current = parent.get_object() if parent is not None and hasattr(parent, "get_object") else parent
    if field is None:
        field = named_field
    reference = getattr(field, "indirect_reference", None)
    if reference is not None:
        return (id(reference.pdf), reference.idnum, reference.generation), field
    return ("direct", id(field)), field


def _apply_text_field_edits(writer, page, edits: Iterable[object]) -> None:
    """Update AcroForm text values without removing their widgets."""
    annotations = page.get("/Annots")
    if not annotations:
        return
    parsed = []
    for edit in edits:
        if not isinstance(edit, dict) or "value" not in edit:
            continue
        rect = edit.get("rect")
        try:
            target_rect = tuple(float(value) for value in rect) if isinstance(rect, (list, tuple)) and len(rect) == 4 else None
        except (TypeError, ValueError):
            target_rect = None
        parsed.append((target_rect, str(edit["value"])))
    if not parsed:
        return
    fields: dict[str, str] = {}
    for reference in annotations:
        widget = reference.get_object()
        if str(widget.get("/Subtype", "")) != "/Widget" or str(_inherited_widget_value(widget, "/FT") or "") not in ("/Tx", "/Ch"):
            continue
        rect = widget.get("/Rect")
        actual_rect = tuple(float(value) for value in rect) if rect and len(rect) == 4 else None
        match = next((value for target, value in parsed if target and actual_rect and all(abs(a - b) <= .25 for a, b in zip(actual_rect, target))), None)
        if match is not None:
            name = _qualified_widget_name(widget)
            if name:
                fields[name] = match
    if fields:
        try:
            writer.update_page_form_field_values(page, fields, auto_regenerate=None)
        except Exception as exc:
            raise ValueError(f"无法更新 PDF 表单文字：{exc}") from exc


def _selected_field_names(reader, page_indices: Iterable[int]) -> set[str]:
    names = set()
    for page_index in set(page_indices):
        for reference in reader.pages[page_index].get("/Annots", []):
            widget = reference.get_object()
            if str(widget.get("/Subtype", "")) == "/Widget":
                name = _qualified_widget_name(widget)
                if name:
                    names.add(name)
    return names


def _avoid_duplicate_form_names(readers, page_orders: list[list[int]]) -> None:
    owners: dict[str, set[int]] = {}
    for source_index, reader in enumerate(readers):
        for name in _selected_field_names(reader, page_orders[source_index]):
            owners.setdefault(name, set()).add(source_index)
    colliding_sources = sorted({source_index for sources in owners.values() if len(sources) > 1 for source_index in sorted(sources)[1:]})
    used_names = set(owners)
    for source_index in colliding_sources:
        prefix = f"Imported{source_index + 1}"
        while any(f"{prefix}.{name}" in used_names for name in owners if source_index in owners[name]):
            prefix += "_"
        readers[source_index].add_form_topname(prefix)


def _prepare_form_resource_names(readers) -> None:
    """Namespace colliding AcroForm /DR names so imported fields keep their /DA fonts."""
    occupied: dict[str, set[str]] = {}
    for source_index, reader in enumerate(readers):
        root = reader.trailer.get("/Root")
        root = root.get_object() if root is not None and hasattr(root, "get_object") else root
        acroform = root.get("/AcroForm") if root else None
        acroform = acroform.get_object() if acroform is not None and hasattr(acroform, "get_object") else acroform
        resources = acroform.get("/DR") if acroform else None
        resources = resources.get_object() if resources is not None and hasattr(resources, "get_object") else resources
        if not isinstance(resources, dict):
            continue
        default_appearance = acroform.get("/DA") if acroform else None
        if source_index > 0 and default_appearance is not None:
            for field_ref in acroform.get("/Fields", []):
                field = field_ref.get_object() if hasattr(field_ref, "get_object") else field_ref
                if field.get("/DA") is None:
                    field[NameObject("/DA")] = TextStringObject(str(default_appearance))
        renames: dict[str, dict[str, str]] = {}
        for category, category_ref in resources.items():
            category_dict = category_ref.get_object() if hasattr(category_ref, "get_object") else category_ref
            if not isinstance(category_dict, dict):
                continue
            names = occupied.setdefault(str(category), set())
            for resource_name in list(category_dict.keys()):
                key = str(resource_name)
                if key not in names:
                    names.add(key)
                    continue
                replacement = f"/Imported{source_index + 1}_{key.lstrip('/')}"
                while replacement in names:
                    replacement = f"_{replacement.lstrip('/')}"
                    replacement = f"/{replacement.lstrip('_')}"
                names.add(replacement)
                renames.setdefault(str(category), {})[key] = replacement
                category_dict[NameObject(replacement)] = category_dict.pop(resource_name)

        if not acroform:
            continue

        def rewrite_default_appearance(value):
            text = str(value)
            for category_renames in renames.values():
                for old_name, new_name in category_renames.items():
                    text = re.sub(rf"(?<!\S){re.escape(old_name)}(?=\s)", new_name, text)
            return TextStringObject(text)

        if renames and acroform.get("/DA") is not None:
            acroform[NameObject("/DA")] = rewrite_default_appearance(acroform["/DA"])

        def update_field(reference):
            field = reference.get_object() if hasattr(reference, "get_object") else reference
            if field.get("/DA") is not None:
                field[NameObject("/DA")] = rewrite_default_appearance(field["/DA"])
            for child in field.get("/Kids", []):
                update_field(child)

        for field in acroform.get("/Fields", []):
            update_field(field)


def _merge_form_resources(writer, readers) -> None:
    """Copy all source AcroForm default resources into the output form dictionary."""
    output_form = writer._root_object.get("/AcroForm")
    output_form = output_form.get_object() if output_form is not None and hasattr(output_form, "get_object") else output_form
    if output_form is None:
        return
    output_resources = output_form.get("/DR")
    output_resources = output_resources.get_object() if output_resources is not None and hasattr(output_resources, "get_object") else output_resources
    if not isinstance(output_resources, dict):
        output_resources = DictionaryObject()
        output_form[NameObject("/DR")] = output_resources
    for reader in readers:
        source_root = reader.trailer.get("/Root")
        source_root = source_root.get_object() if source_root is not None and hasattr(source_root, "get_object") else source_root
        source_form = source_root.get("/AcroForm") if source_root else None
        source_form = source_form.get_object() if source_form is not None and hasattr(source_form, "get_object") else source_form
        source_resources = source_form.get("/DR") if source_form else None
        source_resources = source_resources.get_object() if source_resources is not None and hasattr(source_resources, "get_object") else source_resources
        if not isinstance(source_resources, dict):
            continue
        for category, source_category_ref in source_resources.items():
            source_category = source_category_ref.get_object() if hasattr(source_category_ref, "get_object") else source_category_ref
            output_category_ref = output_resources.get(category)
            output_category = output_category_ref.get_object() if output_category_ref is not None and hasattr(output_category_ref, "get_object") else output_category_ref
            if not isinstance(output_category, dict):
                output_category = DictionaryObject()
                output_resources[NameObject(str(category))] = output_category
            for name, resource in source_category.items():
                if name not in output_category:
                    output_category[name] = resource.clone(writer) if hasattr(resource, "clone") else copy.deepcopy(resource)
        if source_form and source_form.get("/NeedAppearances"):
            output_form[NameObject("/NeedAppearances")] = source_form["/NeedAppearances"]


def save_validated_pdf(
    data: bytes,
    output_path: str | Path,
    expected_pages: int,
    input_paths: Iterable[str | Path] = (),
) -> Path:
    """Write to a sibling temporary file, reopen it, then atomically publish it."""
    output_path = Path(output_path).expanduser().resolve()
    inputs = {Path(path).expanduser().resolve() for path in input_paths}
    if output_path in inputs:
        raise ValueError("输出文件不能覆盖输入 PDF，请选择另一个文件名。")
    if not output_path.parent.is_dir():
        raise FileNotFoundError(f"输出文件夹不存在：\n{output_path.parent}")

    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", suffix=".pdf", prefix=".pdf-tool-",
            dir=output_path.parent, delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
            temporary.write(data)
            temporary.flush()
            os.fsync(temporary.fileno())
        validate_pdf_file(temporary_path, expected_pages)
        temporary_path.replace(output_path)
        return output_path
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()


def merge_pdfs(
    paths: Iterable[str | Path],
    progress: ProgressCallback | None = None,
) -> tuple[bytes, int]:
    _require_pypdf()
    paths = [Path(path).expanduser() for path in paths]
    if len(paths) < 2:
        raise ValueError("请至少添加两个 PDF。")

    writer = PdfWriter()
    expected_pages = 0
    readers = []
    for index, path in enumerate(paths, start=1):
        reader = open_pdf(path)
        readers.append(reader)
        expected_pages += len(reader.pages)
        if progress:
            progress(f"正在读取文件 {index}/{len(paths)}：{path.name}", int(index * 80 / len(paths)))

    _avoid_duplicate_form_names(readers, [list(range(len(reader.pages))) for reader in readers])
    _prepare_form_resource_names(readers)
    for reader in readers:
        writer.append(reader, import_outline=False)
    _merge_form_resources(writer, readers)

    if progress:
        progress("正在检查合并结果…", 88)
    data = _to_bytes(writer)
    validate_pdf_bytes(data, expected_pages)
    if progress:
        progress("合并结果检查通过。", 94)
    return data, expected_pages


def _flatten_writer_forms(writer) -> None:
    fields = writer.get_fields() or {}
    if any(str(field.get("/FT", "")) == "/Sig" for field in fields.values()):
        raise ValueError("检测到数字签名字段。为保留签名字段，请使用交互表单模式导出。")
    values: dict[str, object] = {}
    for name, field in fields.items():
        field_type = str(field.get("/FT", ""))
        value = field.get("/V", field.get("/DV"))
        if field_type == "/Btn":
            values[name] = str(value or "/Off")
        elif field_type in ("/Tx", "/Ch"):
            values[name] = str(value or "")
        elif value is not None:
            values[name] = str(value)
    if values:
        writer.update_page_form_field_values(None, values, auto_regenerate=None, flatten=True)
    for page in writer.pages:
        annotations = page.get("/Annots")
        if not annotations:
            continue
        retained = ArrayObject(
            reference for reference in annotations
            if str(reference.get_object().get("/Subtype", "")) != "/Widget"
        )
        if retained:
            page[NameObject("/Annots")] = retained
        elif NameObject("/Annots") in page:
            del page[NameObject("/Annots")]
    if NameObject("/AcroForm") in writer._root_object:
        del writer._root_object[NameObject("/AcroForm")]


def assemble_workspace(
    payloads: Iterable[bytes],
    page_specs: list[dict],
    form_mode: str = "preserve",
) -> tuple[bytes, int]:
    """Compile an ordered workspace of source PDF pages into one validated PDF."""
    _require_pypdf()
    if form_mode not in ("preserve", "flatten"):
        raise ValueError("表单导出模式无效。")
    sources = [
        _unlock_pdf_reader(PdfReader(BytesIO(payload), strict=True), f"来源 PDF {index + 1}")
        for index, payload in enumerate(payloads)
    ]
    if not sources:
        raise ValueError("请先添加 PDF 文件。")
    if not page_specs:
        raise ValueError("工作区至少需要一页。")

    page_orders: list[list[int]] = [[] for _ in sources]
    for spec in page_specs:
        source_index = int(spec["sourceIndex"])
        page_index = int(spec["pageIndex"])
        if source_index < 0 or source_index >= len(sources):
            raise ValueError("页面引用的来源文件无效。")
        if page_index < 0 or page_index >= len(sources[source_index].pages):
            raise ValueError("页面引用的来源页码超出范围。")
        page_orders[source_index].append(page_index)
    _avoid_duplicate_form_names(sources, page_orders)
    _prepare_form_resource_names(sources)

    writer = PdfWriter()
    for spec in page_specs:
        source_index = int(spec["sourceIndex"])
        page_index = int(spec["pageIndex"])
        rotation = int(spec.get("rotation", 0)) % 360
        source = sources[source_index]
        if rotation not in (0, 90, 180, 270):
            raise ValueError("页面旋转角度只能是 0、90、180 或 270 度。")
        writer.append(source, pages=[page_index], import_outline=False)
        output_page = writer.pages[-1]
        _apply_text_field_edits(writer, output_page, spec.get("widgetEdits", []))
        _apply_checkbox_edits(writer, output_page, spec.get("checkboxEdits", []))
        if rotation:
            output_page.rotate(rotation)
        if output_page.rotation:
            output_page.transfer_rotation_to_content()
        overlay = str(spec.get("overlay", ""))
        if overlay:
            try:
                _merge_png_overlay(writer, output_page, overlay)
            except Exception as exc:
                raise ValueError(f"第 {len(writer.pages)} 页的文字或签名图层无效：{exc}") from exc

    _merge_form_resources(writer, sources)
    _copy_metadata(writer, sources[0])
    if form_mode == "flatten":
        _flatten_writer_forms(writer)
    data = _to_bytes(writer)
    validate_pdf_bytes(data, len(page_specs))
    return data, len(page_specs)


def replace_page_range(
    original_path: str | Path,
    replacement_path: str | Path,
    start_page: int,
    end_page: int,
    progress: ProgressCallback | None = None,
) -> tuple[bytes, int, int]:
    """Replace a one-based inclusive target range with every replacement page."""
    return replace_selected_pages(
        original_path, [(replacement_path, "all")], f"{start_page}-{end_page}", progress
    )


def parse_page_selection(expression: str, page_count: int | None = None) -> list[int]:
    """Parse 1-based pages such as '1,3,5-7' or 'all' into zero-based indices."""
    value = expression.strip().lower()
    if value == "all":
        if page_count is None:
            raise ValueError("选择全部页面时必须提供 PDF 页数。")
        return list(range(page_count))
    if not value:
        raise ValueError("请填写页码，例如 1,3,5-7。")
    selected = []
    seen = set()
    for part in value.split(","):
        part = part.strip()
        if not part:
            raise ValueError("页码列表中有空项，请使用 1,3,5-7 这样的格式。")
        pieces = part.split("-")
        if len(pieces) == 1:
            start = end = int(pieces[0])
        elif len(pieces) == 2:
            start, end = (int(piece.strip()) for piece in pieces)
        else:
            raise ValueError("页码范围格式无效，请使用 1,3,5-7。")
        if start < 1 or end < start:
            raise ValueError(f"页码范围无效：{part}")
        for page in range(start, end + 1):
            if page in seen:
                raise ValueError(f"页码 {page} 重复出现。")
            if page_count is not None and page > page_count:
                raise ValueError(f"PDF 共 {page_count} 页，页码 {page} 超出范围。")
            seen.add(page)
            selected.append(page - 1)
    return selected


def replace_selected_pages(
    original_path: str | Path,
    replacement_sources: Iterable[tuple[str | Path, str]],
    target_expression: str,
    progress: ProgressCallback | None = None,
) -> tuple[bytes, int, int]:
    """Replace arbitrary original pages using ordered selections from PDFs."""
    _require_pypdf()
    original = open_pdf(original_path)
    total_original = len(original.pages)
    targets = parse_page_selection(target_expression, total_original)
    if not targets:
        raise ValueError("至少选择一个原 PDF 目标页。")
    readers = [original]
    replacement_orders: list[list[int]] = [[]]
    for source_path, source_expression in replacement_sources:
        source = open_pdf(source_path)
        source_pages = parse_page_selection(source_expression, len(source.pages))
        readers.append(source)
        replacement_orders.append(source_pages)
        if progress:
            progress(f"已读取替换来源：{Path(source_path).name}", 8)
    replacement_count = sum(len(indices) for indices in replacement_orders[1:])
    if replacement_count == 0:
        raise ValueError("替换用 PDF 没有页面。")

    insertion_index = min(targets)
    target_set = set(targets)
    ordered_pages: list[tuple[int, int]] = []
    for index, page in enumerate(original.pages):
        if index == insertion_index:
            for source_index, page_indices in enumerate(replacement_orders[1:], start=1):
                ordered_pages.extend((source_index, page_index) for page_index in page_indices)
        if index not in target_set:
            ordered_pages.append((0, index))
        if progress and (index == total_original - 1 or index % 25 == 0):
            progress(
                f"正在处理原 PDF 第 {index + 1}/{total_original} 页…",
                10 + int((index + 1) * 75 / total_original),
            )
    page_orders: list[list[int]] = [[] for _ in readers]
    for source_index, page_index in ordered_pages:
        page_orders[source_index].append(page_index)
    _avoid_duplicate_form_names(readers, page_orders)
    _prepare_form_resource_names(readers)
    writer = PdfWriter()
    for source_index, page_index in ordered_pages:
        writer.append(readers[source_index], pages=[page_index], import_outline=False)
    _merge_form_resources(writer, readers)
    _copy_metadata(writer, original)
    expected_pages = total_original - len(target_set) + replacement_count
    if progress:
        progress("正在检查替换结果…", 88)
    data = _to_bytes(writer)
    validate_pdf_bytes(data, expected_pages)
    if progress:
        progress("替换结果检查通过。", 94)
    return data, expected_pages, replacement_count


def rotate_pdf_pages(
    input_path: str | Path,
    page_expression: str,
    degrees: int | dict[int, int],
    progress: ProgressCallback | None = None,
) -> tuple[bytes, int]:
    """Rotate selected pages clockwise by 90, 180, or 270 degrees."""
    _require_pypdf()
    reader = open_pdf(input_path)
    page_count = len(reader.pages)
    if isinstance(degrees, dict):
        rotations = {int(index): int(angle) % 360 for index, angle in degrees.items() if int(angle) % 360}
        if any(index < 0 or index >= page_count for index in rotations):
            raise ValueError("旋转页面索引超出 PDF 页数范围。")
        if any(angle not in (90, 180, 270) for angle in rotations.values()):
            raise ValueError("每页旋转角度只能是 90、180 或 270 度。")
        selected = set(rotations)
    else:
        if degrees not in (90, 180, 270):
            raise ValueError("旋转角度只能是 90、180 或 270 度。")
        selected = set(parse_page_selection(page_expression, page_count))
        rotations = {index: degrees for index in selected}
    if not selected:
        raise ValueError("请至少选择一个要旋转的页面。")
    _avoid_duplicate_form_names([reader], [list(range(page_count))])
    _prepare_form_resource_names([reader])
    writer = PdfWriter()
    for index in range(page_count):
        writer.append(reader, pages=[index], import_outline=False)
        page = writer.pages[-1]
        if index in rotations:
            page.rotate(rotations[index])
        if progress and (index == page_count - 1 or index % 25 == 0):
            progress(f"正在旋转第 {index + 1}/{page_count} 页…", 10 + int((index + 1) * 75 / page_count))
    _merge_form_resources(writer, [reader])
    _copy_metadata(writer, reader)
    if progress:
        progress("正在检查旋转结果…", 88)
    data = _to_bytes(writer)
    validate_pdf_bytes(data, page_count)
    if progress:
        progress("旋转结果检查通过。", 94)
    return data, page_count
