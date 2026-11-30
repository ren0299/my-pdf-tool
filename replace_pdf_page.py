"""Replace page 7 of 1.pdf with the pages from 2.pdf.

Run this file from any directory. The input and output paths are resolved
relative to this script, and the original PDFs are left unchanged.
"""

from pathlib import Path
import sys

try:
    from pypdf import PdfReader
except ImportError:
    sys.exit("Missing dependency 'pypdf'. Install it with: python -m pip install pypdf")

from pdf_operations import replace_page_range, save_validated_pdf


def main() -> None:
    folder = Path(__file__).resolve().parent
    original_path = folder / "1.pdf"
    replacement_path = folder / "2.pdf"
    output_path = folder / "1_replaced_page_7.pdf"

    for path in (original_path, replacement_path):
        if not path.is_file():
            sys.exit(f"Input file not found: {path}")

    data, page_count, replacement_count = replace_page_range(
        original_path, replacement_path, 7, 7
    )
    save_validated_pdf(data, output_path, page_count, (original_path, replacement_path))

    print(f"Created: {output_path}")
    print(
        f"Page 7 of 1.pdf was replaced with {replacement_count} page(s) from 2.pdf."
    )
    print(f"Output PDF reopened and validated ({page_count} pages).")


if __name__ == "__main__":
    main()
