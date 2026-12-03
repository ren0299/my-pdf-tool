# Self-use PDF Modify Tool

[English](README.md) | [简体中文](README.zh-CN.md)

A local PDF page management app with a React/TypeScript interface and a Python processing engine. The interface defaults to English; use the language button in the upper-right corner to switch to Simplified Chinese. Files are processed by a service bound to this computer's loopback address.

## Features

- **Import and merge:** Add PDFs, Word documents, or images to the shared page workspace, reorder them, then save the combined result as a new PDF. Images become individual pages. Word conversion uses LibreOffice installed on this computer.
- **Replace pages:** Select contiguous or non-contiguous target and source pages. Sources can come from multiple PDFs, with a before-and-after preview.
- **Page thumbnails:** Preview pages in the browser and synchronize thumbnail selections with page-number fields.
- **Rotate pages:** Rotate individual pages, selected pages, or every page. The thumbnail workspace shows pending orientation changes.
- **Batch replacement:** Apply one replacement rule to multiple target PDFs, validate each result, and download a ZIP with a processing manifest.
- **Templates:** Save reusable page rules and source filenames in this browser. PDF contents are never stored in a template.
- **PDF to editable Word:** Export the current ordered workspace pages as a DOCX using browser-side PDF.js text extraction and the `docx` library. Layout mode reconstructs text lines, approximate indentation, heading levels, and available font styling; plain-flow mode joins nearby lines. Text remains selectable and editable in Word.
- **Text editing focus mode:** Edit existing PDF text and add, move, resize, and style text boxes in an immersive continuous-scroll document view. Page previews load as they approach the viewport, and edits stay aligned with their page and are included in PDF exports.
- **Edit existing PDF text and fields:** Click selectable PDF text or text/combo form fields in Edit Text mode. Changes are tracked for undo/redo and saved by covering the old content and drawing the replacement in place.
- **Output validation:** Reopen generated PDFs and verify page count and page structure before download.
- **Replace and Undo:** For page replacement, rotation, and merging, open the target PDF with the file picker to enable direct replacement. For merging, choose one of the input PDFs as the target. Original bytes are held in a session undo stack and can be restored after replacement. Save As remains available.
- **New / Clear workspace:** A clean workspace clears immediately. Unsaved changes open a Save & Clear / Don't Save / Cancel prompt; Save & Clear clears only after a validated copy is saved. The browser save picker is used when supported, and canceling it keeps the workspace open.
- **Local processing:** The browser sends files only to the local service; no online PDF service is used.
- **Bilingual interface:** English by default, with a persistent English / 简体中文 switch.

## Technology

- Frontend: React, TypeScript, Vite, PDF.js, and `docx` for local Word document generation.
- Local API and PDF engine: Python, FastAPI, Pillow, and pypdf. Word-to-PDF import requires LibreOffice.
- Preview: PDF.js renders pages in the browser; document processing runs through the local API.

## Install and run (Windows)

Requirements: Python 3.10+, Node.js 20+, and npm.

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
cd frontend
npm install
npm run build
cd ..
python run_web_app.py
```

The launcher starts the local service at `http://127.0.0.1:8000` and opens the default browser. Close the launcher window to stop it. Build the frontend once before running the packaged local interface.

### Frontend development

Run the API and Vite development server in separate terminals:

```powershell
# From the project root
.\.venv\Scripts\python -m uvicorn web_server:app --host 127.0.0.1 --port 8000
```

```powershell
# From the frontend directory
npm run dev
```

The development interface is at `http://127.0.0.1:5173`; Vite forwards `/api` requests to the local Python service.

## Use

1. Choose a tool from the sidebar. **PDF to Word** exports the already loaded workspace without asking you to upload the files again.
2. Drop PDF files into the upload area or browse to select them.
3. Select pages in the thumbnail grid or type page expressions such as `2,5,8-10`. Source pages also accept `all`.
4. Run the operation. The app shows processing status, validates output PDFs, and downloads the result through your browser.

Templates are stored in this browser's local storage. They contain page rules and filenames only; reselect the source PDFs after loading a template.

## Command-line and legacy interfaces

- `replace_pdf_page.py` replaces page 7 of `1.pdf` with a page from `2.pdf` in the same directory.
- `pdf_tool_gui.py` is the retained Tkinter desktop interface.

## Limitations

- Encrypted PDFs are not currently supported.
- PDF to Word extracts digital text already present in the PDF. It does not run OCR, so scanned image pages have no editable text. Layout is reconstructed from PDF text coordinates and may need adjustment in Word; embedded images are not exported.
- Direct replacement requires a browser with the File System Access API and a target opened with the relevant file-picker button. Undo backups are kept in memory for the current tab session.
- The same source-page expression is applied to each source PDF in a replacement operation.
- Batch output is a ZIP. Individual failures are listed in `batch-results.json`.
- Processing progress is shown as an activity indicator; remaining time is not estimated.
