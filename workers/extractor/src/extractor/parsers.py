from __future__ import annotations

import base64
import html
import io
import os
import re
import shutil
import subprocess
import zipfile
from contextlib import suppress
from typing import Any

# Entries whose text usually explains what an archive is. They are read inside
# the ZIP without ever extracting it to disk.
_ARCHIVE_MANIFEST_NAMES = {
    "readme",
    "readme.md",
    "readme.txt",
    "package.json",
    "pyproject.toml",
    "cargo.toml",
    "go.mod",
    "requirements.txt",
    "composer.json",
    "pom.xml",
    "build.gradle",
    "manifest.json",
    "index.html",
    "main.py",
}
_ARCHIVE_TEXT_LIMIT = 4_000
_ARCHIVE_ENTRY_READ_LIMIT = 64 * 1024
_ARCHIVE_ENTRY_LIST_LIMIT = 60
_IMAGE_PREVIEW_EDGE = 768


def _decode_text(raw: bytes) -> str:
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="replace")
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="replace")
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        # Many Chinese ZIP entries and downloaded text files are GBK/GB18030.
        return raw.decode("gb18030", errors="replace")


def _archive_manifest(archive: zipfile.ZipFile, infos: list[zipfile.ZipInfo]) -> str:
    chunks: list[str] = []
    for info in infos:
        base = info.filename.rsplit("/", 1)[-1].lower()
        if info.is_dir() or base not in _ARCHIVE_MANIFEST_NAMES:
            continue
        # Small text files only: this is a preview, not an extraction step.
        if info.file_size > _ARCHIVE_ENTRY_READ_LIMIT:
            continue
        try:
            with archive.open(info) as handle:
                raw = handle.read(_ARCHIVE_ENTRY_READ_LIMIT + 1)
            if len(raw) > _ARCHIVE_ENTRY_READ_LIMIT:
                continue
        except (KeyError, OSError, RuntimeError, zipfile.BadZipFile):
            continue
        text = _decode_text(raw).strip()
        if not text:
            continue
        chunks.append(f"--- {info.filename} ---\n{text[:_ARCHIVE_TEXT_LIMIT]}")
        if len(chunks) >= 2:
            break
    return "\n\n".join(chunks)


def _parse_zip(path: str, warnings: list[str]) -> tuple[dict[str, Any], str]:
    try:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
            entries = [info.filename for info in infos[:_ARCHIVE_ENTRY_LIST_LIMIT]]
            metadata: dict[str, Any] = {
                "archive": "zip",
                "entryCount": len(infos),
                "entries": entries,
                "uncompressedBytes": sum(info.file_size for info in infos),
            }
            if len(infos) > len(entries):
                metadata["entryListTruncated"] = True
            return metadata, _archive_manifest(archive, infos)
    except (zipfile.BadZipFile, OSError, RuntimeError) as exc:
        warnings.append(f"zip metadata skipped: {exc}")
        return {}, ""


def _parse_7z(path: str, warnings: list[str]) -> tuple[dict[str, Any], str]:
    try:
        import py7zr  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("py7zr is not installed; 7z metadata extraction skipped")
        return {}, ""

    try:
        with py7zr.SevenZipFile(path, mode="r") as archive:
            infos = archive.list()
            entries = [info.filename for info in infos[:_ARCHIVE_ENTRY_LIST_LIMIT]]
            metadata: dict[str, Any] = {
                "archive": "7z",
                "entryCount": len(infos),
                "entries": entries,
                "uncompressedBytes": sum(info.uncompressed or 0 for info in infos),
            }
            if len(infos) > len(entries):
                metadata["entryListTruncated"] = True
            return metadata, ""
    except Exception as exc:
        warnings.append(f"7z metadata skipped: {exc}")
        return {}, ""


def _parse_rar(path: str, warnings: list[str]) -> tuple[dict[str, Any], str]:
    try:
        import rarfile  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("rarfile is not installed; RAR metadata extraction skipped")
        return {}, ""

    try:
        with rarfile.RarFile(path) as archive:
            infos = archive.infolist()
            entries = [info.filename for info in infos[:_ARCHIVE_ENTRY_LIST_LIMIT]]
            metadata: dict[str, Any] = {
                "archive": "rar",
                "entryCount": len(infos),
                "entries": entries,
                "uncompressedBytes": sum(info.file_size for info in infos),
            }
            if len(infos) > len(entries):
                metadata["entryListTruncated"] = True
            return metadata, ""
    except Exception as exc:
        warnings.append(f"rar metadata skipped: {exc}")
        return {}, ""


def _thumbnail(image: Any) -> dict[str, Any] | None:
    try:
        from PIL import Image, ImageOps  # type: ignore[import-not-found]

        thumb = ImageOps.exif_transpose(image).copy()
        thumb.thumbnail((_IMAGE_PREVIEW_EDGE, _IMAGE_PREVIEW_EDGE))
        if thumb.mode in ("RGBA", "LA", "P"):
            rgba = thumb.convert("RGBA")
            background = Image.new("RGB", rgba.size, (255, 255, 255))
            background.paste(rgba, mask=rgba.split()[-1])
            thumb = background
        elif thumb.mode != "RGB":
            thumb = thumb.convert("RGB")
        buffer = io.BytesIO()
        thumb.save(buffer, format="JPEG", quality=70, optimize=True)
        return {
            "mimeType": "image/jpeg",
            "data": base64.b64encode(buffer.getvalue()).decode("ascii"),
            "width": thumb.width,
            "height": thumb.height,
        }
    except Exception:
        return None


def _render_pdf_page(
    path: str, page_index: int, warnings: list[str]
) -> dict[str, Any] | None:
    try:
        import pypdfium2 as pdfium  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("pypdfium2 is not installed; scanned PDF page preview skipped")
        return None

    document = None
    page = None
    try:
        document = pdfium.PdfDocument(path)
        page = document[page_index]
        width, height = page.get_size()
        scale = max(0.1, min(1.5, 1600 / max(width, height, 1)))
        bitmap = page.render(scale=scale)
        image = bitmap.to_pil()
        return _thumbnail(image)
    except Exception as exc:
        warnings.append(f"pdf page preview skipped: {exc}")
        return None
    finally:
        if page is not None:
            with suppress(Exception):
                page.close()
        if document is not None:
            with suppress(Exception):
                document.close()


def _parse_pdf(
    path: str, max_chars: int, warnings: list[str]
) -> tuple[dict[str, Any], str]:
    try:
        from pypdf import PdfReader  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("pypdf is not installed; PDF text extraction skipped")
        return {}, ""

    try:
        reader = PdfReader(path)
        pages = len(reader.pages)
        if reader.is_encrypted:
            try:
                reader.decrypt("")
            except Exception as exc:
                warnings.append(f"pdf is encrypted; text extraction skipped: {exc}")
                return {"pdfPages": pages, "pdfEncrypted": True}, ""

        # First pages carry the title/header, last pages carry totals/signatures.
        indices = sorted({*range(min(3, pages)), *range(max(0, pages - 3), pages)})
        chunks: list[str] = []
        for index in indices:
            try:
                text = reader.pages[index].extract_text() or ""
            except Exception as exc:  # a malformed page must not kill the file
                warnings.append(f"pdf page {index + 1} skipped: {exc}")
                continue
            if text.strip():
                chunks.append(f"--- page {index + 1} ---\n{text.strip()}")
        text = "\n\n".join(chunks).strip()
        metadata: dict[str, Any] = {
            "pdfPages": pages,
            "pdfSampledPages": [index + 1 for index in indices],
            "pdfTextExtracted": bool(text),
        }
        if not text and pages > 0:
            metadata["scannedPdf"] = True
            preview = _render_pdf_page(path, 0, warnings)
            if preview:
                metadata["pagePreview"] = preview
        return metadata, text[:max_chars]
    except Exception as exc:
        warnings.append(f"pdf parsing failed: {exc}")
        return {}, ""


def _parse_docx(
    path: str, max_chars: int, warnings: list[str]
) -> tuple[dict[str, Any], str]:
    try:
        import docx  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("python-docx is not installed; DOCX text extraction skipped")
        return {}, ""

    try:
        document = docx.Document(path)
        paragraphs = [
            paragraph.text for paragraph in document.paragraphs[:200] if paragraph.text
        ]
        table_lines: list[str] = []
        for table in document.tables[:5]:
            for row in table.rows[:10]:
                cells = [cell.text.strip() for cell in row.cells[:8]]
                if any(cells):
                    table_lines.append(" | ".join(cells))
        text = "\n".join([*paragraphs, *table_lines]).strip()
        return {
            "docxParagraphs": len(document.paragraphs),
            "docxTables": len(document.tables),
            "docxTextExtracted": bool(text),
        }, text[:max_chars]
    except Exception as exc:
        warnings.append(f"docx parsing failed: {exc}")
        return {}, ""


def _cell_text(value: Any) -> str:
    if value is None:
        return ""
    text = str(value).replace("\r", " ").replace("\n", " ").strip()
    return text[:200]


def _parse_xlsx(
    path: str, max_chars: int, warnings: list[str]
) -> tuple[dict[str, Any], str]:
    try:
        from openpyxl import load_workbook  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("openpyxl is not installed; XLSX text extraction skipped")
        return {}, ""

    workbook = None
    try:
        workbook = load_workbook(path, read_only=True, data_only=True)
        sheet_names = list(workbook.sheetnames)[:20]
        previews: dict[str, list[list[str]]] = {}
        lines: list[str] = []
        for name in sheet_names:
            sheet = workbook[name]
            rows: list[list[str]] = []
            for row in sheet.iter_rows(
                min_row=1, max_row=6, max_col=8, values_only=True
            ):
                cells = [_cell_text(value) for value in row]
                while cells and not cells[-1]:
                    cells.pop()
                if any(cells):
                    rows.append(cells)
                    lines.append(" | ".join(cell for cell in cells if cell))
            previews[name] = rows[:6]
        text = "\n".join(lines).strip()
        return {
            "spreadsheetSheets": sheet_names,
            "sheetCount": len(workbook.sheetnames),
            "spreadsheetRows": previews,
            "spreadsheetTextExtracted": bool(text),
        }, text[:max_chars]
    except Exception as exc:
        warnings.append(f"xlsx parsing failed: {exc}")
        return {}, ""
    finally:
        if workbook is not None:
            with suppress(Exception):
                workbook.close()


def _parse_pptx(
    path: str, max_chars: int, warnings: list[str]
) -> tuple[dict[str, Any], str]:
    try:
        from pptx import Presentation  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("python-pptx is not installed; PPTX text extraction skipped")
        return {}, ""

    try:
        presentation = Presentation(path)
        slides = list(presentation.slides)[:12]
        titles: list[str] = []
        lines: list[str] = []
        for index, slide in enumerate(slides, start=1):
            title_shape = slide.shapes.title
            title = (
                title_shape.text.strip()
                if title_shape is not None and title_shape.has_text_frame
                else ""
            )
            if title:
                titles.append(title)
            body: list[str] = []
            for shape in slide.shapes:
                if shape == title_shape or not getattr(shape, "has_text_frame", False):
                    continue
                text = shape.text.strip()
                if text:
                    body.append(text)
            if title or body:
                lines.append(f"--- slide {index}: {title or '(untitled)'} ---")
                lines.extend(body[:8])
        text = "\n".join(lines).strip()
        return {
            "slideCount": len(presentation.slides),
            "slideTitles": titles,
            "pptxTextExtracted": bool(text),
        }, text[:max_chars]
    except Exception as exc:
        warnings.append(f"pptx parsing failed: {exc}")
        return {}, ""


def _parse_odf(
    path: str, max_chars: int, warnings: list[str]
) -> tuple[dict[str, Any], str]:
    """Read ODF content.xml; the archive is opened, never extracted."""
    try:
        with zipfile.ZipFile(path) as archive:
            raw = archive.read("content.xml")
    except (KeyError, zipfile.BadZipFile, OSError, RuntimeError) as exc:
        warnings.append(f"odf parsing skipped: {exc}")
        return {}, ""

    try:
        markup = raw.decode("utf-8", errors="replace")
        # Keep paragraph/table boundaries readable before stripping tags.
        markup = re.sub(r"</text:(p|h|table-cell|table-row)>", "\n", markup)
        text = html.unescape(re.sub(r"<[^>]+>", " ", markup))
        text = re.sub(r"[ \t]+", " ", text)
        text = re.sub(r"\n\s*\n+", "\n", text).strip()
        return {"odfTextExtracted": bool(text)}, text[:max_chars]
    except Exception as exc:
        warnings.append(f"odf parsing failed: {exc}")
        return {}, ""


def _try_ocr(image: Any, max_chars: int, warnings: list[str]) -> str:
    """Optional local OCR. Runs only when pytesseract and tesseract exist."""
    try:
        import pytesseract  # type: ignore[import-not-found]
    except ImportError:
        return ""
    if not shutil.which(os.environ.get("TESSERACT_CMD", "tesseract")):
        return ""

    try:
        language = os.environ.get("PIFV_OCR_LANG", "eng")
        text = pytesseract.image_to_string(image, lang=language, timeout=10).strip()
        return text[:max_chars]
    except (subprocess.SubprocessError, OSError, RuntimeError) as exc:
        warnings.append(f"image OCR skipped: {exc}")
        return ""


def _parse_image(
    path: str, max_chars: int, warnings: list[str]
) -> tuple[dict[str, Any], str]:
    try:
        from PIL import ExifTags, Image  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("Pillow is not installed; image metadata and preview skipped")
        return {}, ""

    try:
        with Image.open(path) as image:
            metadata: dict[str, Any] = {
                "imageWidth": image.width,
                "imageHeight": image.height,
                "imageFormat": image.format,
            }
            exif = image.getexif()
            if exif:
                decoded = {
                    ExifTags.TAGS.get(key, str(key)): value
                    for key, value in list(exif.items())[:50]
                }
                metadata["exif"] = decoded
            preview = _thumbnail(image)
            if preview:
                metadata["imagePreview"] = preview
            ocr_text = _try_ocr(image, min(max_chars, 1_500), warnings)
            if ocr_text:
                metadata["ocrText"] = ocr_text
            return metadata, ocr_text
    except Exception as exc:
        warnings.append(f"image metadata skipped: {exc}")
        return {}, ""


def parse_by_extension(
    path: str,
    extension: str,
    *,
    max_chars: int,
    warnings: list[str],
) -> tuple[dict[str, Any], str]:
    """Parse only by extension; never extract archives and never write files."""
    if extension in {".xlsx", ".xlsm"}:
        return _parse_xlsx(path, max_chars, warnings)
    if extension == ".pptx":
        return _parse_pptx(path, max_chars, warnings)
    if extension in {".odt", ".ods", ".odp"}:
        return _parse_odf(path, max_chars, warnings)
    if extension in {".zip", ".epub", ".jar", ".xpi"}:
        return _parse_zip(path, warnings)
    if extension == ".7z":
        return _parse_7z(path, warnings)
    if extension == ".rar":
        return _parse_rar(path, warnings)
    if extension == ".pdf":
        return _parse_pdf(path, max_chars, warnings)
    if extension == ".docx":
        return _parse_docx(path, max_chars, warnings)
    if extension in {
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".bmp",
        ".tif",
        ".tiff",
        ".heic",
    }:
        return _parse_image(path, max_chars, warnings)
    return {}, ""
