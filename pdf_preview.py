"""Rasterize PDF pages for the desktop preview panels."""

from __future__ import annotations

try:
    import pypdfium2 as pdfium
except ImportError:
    pdfium = None


def render_page(source: str | bytes, page_number: int, max_width: int = 520):
    """Render a one-based page into a bounded PIL image."""
    if pdfium is None:
        raise RuntimeError("页面预览需要 pypdfium2 和 Pillow：python -m pip install pypdfium2 Pillow")
    document = pdfium.PdfDocument(source)
    try:
        if page_number < 1 or page_number > len(document):
            raise ValueError(f"页码 {page_number} 超出 PDF 页数范围（共 {len(document)} 页）。")
        page = document[page_number - 1]
        try:
            width, _ = page.get_size()
            bitmap = page.render(scale=min(1.0, max_width / max(width, 1)))
            try:
                return bitmap.to_pil().convert("RGB")
            finally:
                bitmap.close()
        finally:
            page.close()
    finally:
        document.close()
