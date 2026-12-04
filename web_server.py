"""Loopback-only API for the React PDF workbench."""

from __future__ import annotations

from io import BytesIO
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
from urllib.parse import quote
import zipfile

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps

from pdf_operations import assemble_workspace, merge_pdfs, replace_selected_pages, rotate_pdf_pages


app = FastAPI(title="PDF Modify Tool", docs_url=None, redoc_url=None)
ROOT = Path(__file__).resolve().parent


async def _read_pdf(upload: UploadFile) -> tuple[str, bytes]:
    filename = Path((upload.filename or "document.pdf").replace("\\", "/")).name
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail=f"只支持 PDF 文件：{filename}")
    content = await upload.read()
    if not content:
        raise HTTPException(status_code=400, detail=f"文件为空：{filename}")
    return filename, content


def _stage(payloads: list[tuple[str, bytes]], folder: str, prefix: str) -> list[Path]:
    directory = Path(folder)
    directory.mkdir(parents=True, exist_ok=True)
    paths = []
    for index, (filename, content) in enumerate(payloads):
        safe_name = Path(filename.replace("\\", "/")).name
        path = directory / f"{prefix}_{index}_{safe_name}"
        path.write_bytes(content)
        paths.append(path)
    return paths


def _response(data: bytes, filename: str, media_type: str = "application/pdf") -> Response:
    safe_ascii = "".join(char if char.isascii() and char.isalnum() or char in "._-" else "_" for char in filename)
    encoded = quote(filename)
    return Response(
        content=data,
        media_type=media_type,
        headers={"Content-Disposition": f"attachment; filename=\"{safe_ascii}\"; filename*=UTF-8''{encoded}"},
    )


def _handle_pdf_error(exc: Exception) -> HTTPException:
    return HTTPException(status_code=422, detail=str(exc) or exc.__class__.__name__)


@app.get("/api/health")
async def health():
    return {"ok": True}


@app.post("/api/merge")
async def merge(files: list[UploadFile] = File(...)):
    payloads = [await _read_pdf(file) for file in files]
    if len(payloads) < 2:
        raise HTTPException(status_code=400, detail="合并至少需要两个 PDF。")

    def process():
        with tempfile.TemporaryDirectory(prefix="pdf-tool-merge-") as temp:
            paths = _stage(payloads, temp, "merge")
            data, _ = merge_pdfs(paths)
            return data

    try:
        return _response(await run_in_threadpool(process), "merged.pdf")
    except Exception as exc:
        raise _handle_pdf_error(exc) from exc


@app.post("/api/import/convert")
async def convert_import_file(file: UploadFile = File(...)):
    """Convert a local image or Word document into PDF pages for the workspace."""
    filename = Path((file.filename or "document").replace("\\", "/")).name
    suffix = Path(filename).suffix.lower()
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail=f"文件为空：{filename}")

    if suffix in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}:
        try:
            with Image.open(BytesIO(content)) as image:
                frames = []
                for frame_index in range(getattr(image, "n_frames", 1)):
                    image.seek(frame_index)
                    frame = ImageOps.exif_transpose(image.copy())
                    if frame.mode in {"RGBA", "LA"} or "transparency" in frame.info:
                        rgba = frame.convert("RGBA")
                        background = Image.new("RGBA", rgba.size, "white")
                        background.alpha_composite(rgba)
                        frame = background.convert("RGB")
                    else:
                        frame = frame.convert("RGB")
                    frames.append(frame)
                if not frames:
                    raise ValueError("图片没有可导入的页面。")
                output = BytesIO()
                frames[0].save(output, format="PDF", save_all=True, append_images=frames[1:], resolution=150)
                return _response(output.getvalue(), f"{Path(filename).stem}.pdf")
        except Exception as exc:
            raise HTTPException(status_code=422, detail=f"无法读取图片 {filename}：{exc}") from exc

    if suffix not in {".doc", ".docx", ".odt", ".rtf"}:
        raise HTTPException(status_code=400, detail=f"不支持的文件类型：{suffix or filename}")
    office = shutil.which("libreoffice") or shutil.which("soffice")
    if not office:
        raise HTTPException(status_code=501, detail="转换 Word 文件需要安装 LibreOffice；PDF 和图片仍可直接导入。")

    try:
        with tempfile.TemporaryDirectory(prefix="pdf-tool-import-") as temp:
            folder = Path(temp)
            input_path = folder / filename
            input_path.write_bytes(content)
            profile = (folder / "lo-profile").as_uri()
            result = subprocess.run(
                [office, "--headless", f"-env:UserInstallation={profile}", "--convert-to", "pdf", "--outdir", str(folder), str(input_path)],
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            output_path = folder / f"{input_path.stem}.pdf"
            if result.returncode != 0 or not output_path.is_file():
                detail = (result.stderr or result.stdout).strip()
                raise ValueError(detail or "LibreOffice 无法转换该文档。")
            return _response(output_path.read_bytes(), f"{input_path.stem}.pdf")
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=504, detail="Word 文档转换超时；请尝试较小的文件。") from exc
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"无法转换 Word 文件 {filename}：{exc}") from exc


@app.post("/api/workspace/compile")
async def compile_workspace(
    files: list[UploadFile] = File(...),
    pages: str = Form(...),
    formMode: str = Form("preserve"),
):
    try:
        payloads = []
        for file in files:
            _, content = await _read_pdf(file)
            payloads.append(content)
        page_specs = json.loads(pages)
        if not isinstance(page_specs, list):
            raise ValueError("工作区页面列表无效。")
        data, _ = await run_in_threadpool(assemble_workspace, payloads, page_specs, formMode)
        return _response(data, "pdf-workspace.pdf")
    except Exception as exc:
        raise _handle_pdf_error(exc) from exc


def _replace_payloads(original: tuple[str, bytes], sources: list[tuple[str, bytes]], target_pages: str, source_pages: str) -> bytes:
    with tempfile.TemporaryDirectory(prefix="pdf-tool-replace-") as temp:
        original_path = _stage([original], temp, "original")[0]
        source_paths = _stage(sources, temp, "source")
        data, _, _ = replace_selected_pages(
            original_path,
            [(path, source_pages) for path in source_paths],
            target_pages,
        )
        return data


@app.post("/api/replace")
async def replace(
    original: UploadFile = File(...),
    sources: list[UploadFile] = File(...),
    target_pages: str = Form(...),
    source_pages: str = Form("all"),
):
    original_payload = await _read_pdf(original)
    source_payloads = [await _read_pdf(file) for file in sources]
    if not source_payloads:
        raise HTTPException(status_code=400, detail="请添加至少一个替换来源 PDF。")
    try:
        data = await run_in_threadpool(_replace_payloads, original_payload, source_payloads, target_pages, source_pages)
        return _response(data, f"{Path(original_payload[0]).stem}_replaced.pdf")
    except Exception as exc:
        raise _handle_pdf_error(exc) from exc


@app.post("/api/replace-preview")
async def replace_preview(
    original: UploadFile = File(...),
    sources: list[UploadFile] = File(...),
    target_pages: str = Form(...),
    source_pages: str = Form("all"),
):
    original_payload = await _read_pdf(original)
    source_payloads = [await _read_pdf(file) for file in sources]
    try:
        data = await run_in_threadpool(_replace_payloads, original_payload, source_payloads, target_pages, source_pages)
        return Response(content=data, media_type="application/pdf")
    except Exception as exc:
        raise _handle_pdf_error(exc) from exc


@app.post("/api/rotate")
async def rotate(
    file: UploadFile = File(...),
    rotations: str = Form(...),
):
    payload = await _read_pdf(file)
    try:
        raw = json.loads(rotations)
        angles = {int(index): int(degrees) for index, degrees in raw.items()}
        if not angles:
            raise ValueError("请先旋转至少一个页面。")

        def process():
            with tempfile.TemporaryDirectory(prefix="pdf-tool-rotate-") as temp:
                input_path = _stage([payload], temp, "input")[0]
                data, _ = rotate_pdf_pages(input_path, "all", angles)
                return data

        data = await run_in_threadpool(process)
        return _response(data, f"{Path(payload[0]).stem}_rotated.pdf")
    except Exception as exc:
        raise _handle_pdf_error(exc) from exc


@app.post("/api/batch-replace")
async def batch_replace(
    originals: list[UploadFile] = File(...),
    sources: list[UploadFile] = File(...),
    target_pages: str = Form(...),
    source_pages: str = Form("all"),
):
    original_payloads = [await _read_pdf(file) for file in originals]
    source_payloads = [await _read_pdf(file) for file in sources]
    if not original_payloads or not source_payloads:
        raise HTTPException(status_code=400, detail="请添加原 PDF 和替换来源 PDF。")

    def process():
        results = []
        with tempfile.TemporaryDirectory(prefix="pdf-tool-batch-") as temp:
            source_paths = _stage(source_payloads, temp, "source")
            used_names: dict[str, int] = {}
            for filename, content in original_payloads:
                original_path = _stage([(filename, content)], temp, "original")[0]
                stem = Path(filename).stem
                used_names[stem.casefold()] = used_names.get(stem.casefold(), 0) + 1
                number = used_names[stem.casefold()]
                output_name = f"{stem}{f'_{number}' if number > 1 else ''}_replaced.pdf"
                try:
                    data, pages, inserted = replace_selected_pages(
                        original_path,
                        [(path, source_pages) for path in source_paths],
                        target_pages,
                    )
                    results.append({"input": filename, "output": output_name, "pages": pages, "inserted": inserted, "data": data, "error": None})
                except Exception as exc:
                    results.append({"input": filename, "output": None, "pages": 0, "inserted": 0, "data": None, "error": str(exc)})
        archive = BytesIO()
        manifest = []
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
            for result in results:
                manifest.append({key: result[key] for key in ("input", "output", "pages", "inserted", "error")})
                if result["data"] is not None:
                    bundle.writestr(result["output"], result["data"])
            bundle.writestr("batch-results.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        return archive.getvalue()

    try:
        data = await run_in_threadpool(process)
        return _response(data, "pdf-batch-results.zip", "application/zip")
    except Exception as exc:
        raise _handle_pdf_error(exc) from exc


frontend_dist = ROOT / "frontend" / "dist"
if frontend_dist.is_dir():
    app.mount("/", StaticFiles(directory=frontend_dist, html=True), name="frontend")

