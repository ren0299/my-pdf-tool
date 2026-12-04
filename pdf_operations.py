"""PDF assembly and output validation helpers for the desktop app."""

from __future__ import annotations

import base64
import copy
from io import BytesIO
import os
from pathlib import Path
import tempfile
from typing import Callable, Iterable
import zlib

from PIL import Image

try:
    from pypdf import PdfReader, PdfWriter
    from pypdf._page import PageObject
    from pypdf.generic import ArrayObject, DecodedStreamObject, DictionaryObject, NameObject, NumberObject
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


def _remove_edited_widgets(page, widget_edits: Iterable[object]) -> None:
    """Remove edited widgets by field name or their source-PDF rectangle."""
    names: set[str] = set()
    rectangles: list[tuple[float, float, float, float]] = []
    for edit in widget_edits:
        if isinstance(edit, dict):
            name = edit.get("name")
            rect = edit.get("rect")
            if name:
                names.add(str(name))
            if isinstance(rect, (list, tuple)) and len(rect) == 4:
                try:
                    rectangles.append(tuple(float(value) for value in rect))
                except (TypeError, ValueError):
                    pass
        elif edit:
            names.add(str(edit))
    if not names and not rectangles:
        return
    annotations = page.get("/Annots")
    if not annotations:
        return
    retained = ArrayObject()
    for reference in annotations:
        annotation = reference.get_object()
        if str(annotation.get("/Subtype", "")) != "/Widget":
            retained.append(reference)
            continue
        parts = []
        current = annotation
        visited = set()
        while current is not None and id(current) not in visited:
            visited.add(id(current))
            name = current.get("/T")
            if name:
                parts.append(str(name))
            parent = current.get("/Parent")
            current = parent.get_object() if parent is not None and hasattr(parent, "get_object") else parent
        full_name = ".".join(reversed(parts))
        rect = annotation.get("/Rect")
        annotation_rect = tuple(float(value) for value in rect) if rect and len(rect) == 4 else None
        matches_rect = annotation_rect is not None and any(
            all(abs(actual - expected) <= 1.0 for actual, expected in zip(annotation_rect, target))
            for target in rectangles
        )
        if full_name not in names and not matches_rect:
            retained.append(reference)
    if retained:
        page[NameObject("/Annots")] = retained
    elif NameObject("/Annots") in page:
        del page[NameObject("/Annots")]


def _apply_checkbox_edits(page, checkbox_edits: Iterable[object]) -> None:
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
    grouped_values: dict[int, tuple[object, NameObject | None]] = {}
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
                normal[NameObject(f"/{on_value}")] = mark
            except (TypeError, ValueError):
                pass
        current = widget
        visited.clear()
        while current is not None and id(current) not in visited:
            visited.add(id(current))
            if current is widget or current.get("/T") is not None or current.get("/FT") is not None:
                current_id = id(current)
                prior = grouped_values.get(current_id)
                if prior is None or checked:
                    grouped_values[current_id] = (current, state if checked else None)
            parent = current.get("/Parent")
            current = parent.get_object() if parent is not None and hasattr(parent, "get_object") else parent
    for field, selected_state in grouped_values.values():
        field[NameObject("/V")] = selected_state or NameObject("/Off")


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


def _flatten_checkbox_widgets(page) -> list[tuple[float, float, float, float, bool]]:
    """Turn small native checkbox widgets into stable page graphics before export."""
    annotations = page.get("/Annots")
    if not annotations:
        return []
    marks: list[tuple[float, float, float, float, bool]] = []
    retained = ArrayObject()
    for reference in annotations:
        widget = reference.get_object()
        if str(widget.get("/Subtype", "")) != "/Widget" or str(_inherited_widget_value(widget, "/FT") or "") != "/Btn":
            retained.append(reference)
            continue
        flags = int(_inherited_widget_value(widget, "/Ff") or 0)
        rect = widget.get("/Rect")
        if flags & (32768 | 65536) or not rect or len(rect) != 4:
            retained.append(reference)
            continue
        x0, y0, x1, y1 = (float(value) for value in rect)
        width = abs(x1 - x0)
        height = abs(y1 - y0)
        aspect = width / height if height else 0
        if width <= 0 or height <= 0 or width > 26 or height > 26 or not .65 <= aspect <= 1.55:
            retained.append(reference)
            continue
        appearance_state = widget.get("/AS")
        field_value = _inherited_widget_value(widget, "/V")
        checked = str(appearance_state or field_value or "/Off") != "/Off"
        marks.append((min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1), checked))
    if retained:
        page[NameObject("/Annots")] = retained
    elif NameObject("/Annots") in page:
        del page[NameObject("/Annots")]
    return marks


def _draw_flattened_checkboxes(writer, page, marks: Iterable[tuple[float, float, float, float, bool]]) -> None:
    commands = []
    for x0, y0, x1, y1, checked in marks:
        width = x1 - x0
        height = y1 - y0
        border = max(.45, min(width, height) * .065)
        commands.append(f"q 1 1 1 rg 0 0 0 RG {border:.3f} w {x0:.3f} {y0:.3f} {width:.3f} {height:.3f} re B Q")
        if checked:
            line = max(.8, min(width, height) * .12)
            commands.append(
                f"q 0 0 0 RG {line:.3f} w 1 J 1 j "
                f"{x0 + width * .15:.3f} {y0 + height * .50:.3f} m "
                f"{x0 + width * .40:.3f} {y0 + height * .23:.3f} l "
                f"{x0 + width * .86:.3f} {y0 + height * .82:.3f} l S Q"
            )
    if not commands:
        return
    content = DecodedStreamObject()
    content.set_data(("\n".join(commands)).encode("ascii"))
    content_reference = writer._add_object(content)
    previous = page.get("/Contents")
    if previous is None:
        contents = ArrayObject()
    else:
        resolved = previous.get_object() if hasattr(previous, "get_object") else previous
        contents = ArrayObject(resolved) if isinstance(resolved, ArrayObject) else ArrayObject([previous])
    contents.append(content_reference)
    page[NameObject("/Contents")] = contents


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
    for index, path in enumerate(paths, start=1):
        reader = open_pdf(path)
        expected_pages += len(reader.pages)
        writer.append(reader)
        if progress:
            progress(f"正在读取文件 {index}/{len(paths)}：{path.name}", int(index * 80 / len(paths)))

    if progress:
        progress("正在检查合并结果…", 88)
    data = _to_bytes(writer)
    validate_pdf_bytes(data, expected_pages)
    if progress:
        progress("合并结果检查通过。", 94)
    return data, expected_pages


def assemble_workspace(payloads: Iterable[bytes], page_specs: list[dict]) -> tuple[bytes, int]:
    """Compile an ordered workspace of source PDF pages into one validated PDF."""
    _require_pypdf()
    sources = [
        _unlock_pdf_reader(PdfReader(BytesIO(payload), strict=True), f"来源 PDF {index + 1}")
        for index, payload in enumerate(payloads)
    ]
    if not sources:
        raise ValueError("请先添加 PDF 文件。")
    if not page_specs:
        raise ValueError("工作区至少需要一页。")

    writer = PdfWriter()
    for spec in page_specs:
        source_index = int(spec["sourceIndex"])
        page_index = int(spec["pageIndex"])
        rotation = int(spec.get("rotation", 0)) % 360
        if source_index < 0 or source_index >= len(sources):
            raise ValueError("页面引用的来源文件无效。")
        source = sources[source_index]
        if page_index < 0 or page_index >= len(source.pages):
            raise ValueError("页面引用的来源页码超出范围。")
        if rotation not in (0, 90, 180, 270):
            raise ValueError("页面旋转角度只能是 0、90、180 或 270 度。")
        page = copy.copy(source.pages[page_index])
        _apply_checkbox_edits(page, spec.get("checkboxEdits", []))
        _remove_edited_widgets(page, spec.get("widgetEdits", []))
        flattened_checkboxes = _flatten_checkbox_widgets(page)
        output_page = writer.add_page(page)
        _draw_flattened_checkboxes(writer, output_page, flattened_checkboxes)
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

    _copy_metadata(writer, sources[0])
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
    replacements = []
    for source_path, source_expression in replacement_sources:
        source = open_pdf(source_path)
        source_pages = parse_page_selection(source_expression, len(source.pages))
        replacements.extend(source.pages[index] for index in source_pages)
        if progress:
            progress(f"已读取替换来源：{Path(source_path).name}", 8)
    replacement_count = len(replacements)
    if replacement_count == 0:
        raise ValueError("替换用 PDF 没有页面。")

    writer = PdfWriter()
    insertion_index = min(targets)
    target_set = set(targets)
    for index, page in enumerate(original.pages):
        if index == insertion_index:
            for replacement_page in replacements:
                writer.add_page(replacement_page)
        if index not in target_set:
            writer.add_page(page)
        if progress and (index == total_original - 1 or index % 25 == 0):
            progress(
                f"正在处理原 PDF 第 {index + 1}/{total_original} 页…",
                10 + int((index + 1) * 75 / total_original),
            )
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
    writer = PdfWriter()
    for index, page in enumerate(reader.pages):
        if index in rotations:
            page.rotate(rotations[index])
        writer.add_page(page)
        if progress and (index == page_count - 1 or index % 25 == 0):
            progress(f"正在旋转第 {index + 1}/{page_count} 页…", 10 + int((index + 1) * 75 / page_count))
    _copy_metadata(writer, reader)
    if progress:
        progress("正在检查旋转结果…", 88)
    data = _to_bytes(writer)
    validate_pdf_bytes(data, page_count)
    if progress:
        progress("旋转结果检查通过。", 94)
    return data, page_count
