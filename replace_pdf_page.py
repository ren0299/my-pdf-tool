"""Replace page 7 of 1.pdf with the pages from 2.pdf.

Run this file from any directory. The input and output paths are resolved
relative to this script, and the original PDFs are left unchanged.
"""

from pathlib import Path
import sys

try:
    from pypdf import PdfReader, PdfWriter
except ImportError:
    sys.exit("Missing dependency 'pypdf'. Install it with: python -m pip install pypdf")


def main() -> None:
    folder = Path(__file__).resolve().parent
    original_path = folder / "1.pdf"
    replacement_path = folder / "2.pdf"
    output_path = folder / "1_replaced_page_7.pdf"

    for path in (original_path, replacement_path):
        if not path.is_file():
            sys.exit(f"Input file not found: {path}")

    original = PdfReader(str(original_path))
    replacement = PdfReader(str(replacement_path))

    if original.is_encrypted or replacement.is_encrypted:
        sys.exit("Encrypted PDFs are not supported by this script.")
    if len(original.pages) < 7:
        sys.exit(f"1.pdf has {len(original.pages)} pages; it must have at least 7.")
    if not replacement.pages:
        sys.exit("2.pdf has no pages to use as the replacement.")

    writer = PdfWriter()
    for index, page in enumerate(original.pages):
        if index == 6:
            for replacement_page in replacement.pages:
                writer.add_page(replacement_page)
        else:
            writer.add_page(page)

    if original.metadata:
        metadata = {
            str(key): str(value)
            for key, value in original.metadata.items()
            if key and value is not None
        }
        if metadata:
            writer.add_metadata(metadata)

    with output_path.open("wb") as output_file:
        writer.write(output_file)

    print(f"Created: {output_path}")
    print(
        f"Page 7 of 1.pdf was replaced with {len(replacement.pages)} page(s) from 2.pdf."
    )


if __name__ == "__main__":
    main()
