from __future__ import annotations

import base64
import html
import io
import os
import re
import zipfile
from contextlib import suppress
from typing import Any

from extractor.media import MEDIA_EXTENSIONS, parse_media, probe_media
from extractor.ocr import try_ocr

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


def _is_manifest_entry(name: str) -> bool:
    base = name.rsplit("/", 1)[-1].lower()
    return base in _ARCHIVE_MANIFEST_NAMES


def _prioritize_archive_names(names: list[str], limit: int = _ARCHIVE_ENTRY_LIST_LIMIT) -> list[str]:
    """Ensure key manifests and shallow top-level files are kept even past index 60."""
    manifests: list[str] = []
    shallow: list[str] = []
    rest: list[str] = []
    seen: set[str] = set()
    for name in names:
        if not name or name in seen:
            continue
        seen.add(name)
        if _is_manifest_entry(name):
            manifests.append(name)
        elif name.count("/") <= 2:
            shallow.append(name)
        else:
            rest.append(name)
    return (manifests + shallow + rest)[:limit]


def _format_manifest_chunk(filename: str, raw: bytes) -> str:
    if len(raw) > _ARCHIVE_ENTRY_READ_LIMIT or b"\x00" in raw[:2000]:
        return ""
    text = _decode_text(raw).strip()
    if not text:
        return ""
    return f"--- {filename} ---\n{text[:_ARCHIVE_TEXT_LIMIT]}"


def _archive_manifest(archive: zipfile.ZipFile, infos: list[zipfile.ZipInfo]) -> str:
    chunks: list[str] = []
    for info in infos:
        if info.is_dir() or not _is_manifest_entry(info.filename):
            continue
        # Small text files only: this is a preview, not an extraction step.
        if info.file_size > _ARCHIVE_ENTRY_READ_LIMIT:
            continue
        try:
            with archive.open(info) as handle:
                raw = handle.read(_ARCHIVE_ENTRY_READ_LIMIT + 1)
        except (KeyError, OSError, RuntimeError, zipfile.BadZipFile):
            continue
        chunk = _format_manifest_chunk(info.filename, raw)
        if not chunk:
            continue
        chunks.append(chunk)
        if len(chunks) >= 2:
            break
    return "\n\n".join(chunks)


def _parse_zip(path: str, warnings: list[str]) -> tuple[dict[str, Any], str]:
    try:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
            all_names = [info.filename for info in infos]
            entries = _prioritize_archive_names(all_names, _ARCHIVE_ENTRY_LIST_LIMIT)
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
        import py7zr.io  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("py7zr is not installed; 7z metadata extraction skipped")
        return {}, ""

    try:
        with py7zr.SevenZipFile(path, mode="r") as archive:
            infos = archive.list()
            entries = _prioritize_archive_names([info.filename for info in infos], _ARCHIVE_ENTRY_LIST_LIMIT)
            manifest_infos = [
                info
                for info in infos
                if not getattr(info, "is_directory", False)
                and _is_manifest_entry(info.filename)
                and 0 < (info.uncompressed or 0) <= _ARCHIVE_ENTRY_READ_LIMIT
            ][:2]
            manifest_chunks: list[str] = []
            if manifest_infos:
                try:
                    factory = py7zr.io.BytesIOFactory(limit=_ARCHIVE_ENTRY_READ_LIMIT)
                    archive.extract(targets=[info.filename for info in manifest_infos], factory=factory)
                    for info in manifest_infos:
                        bio = factory.products.get(info.filename)
                        if bio is None:
                            continue
                        chunk = _format_manifest_chunk(info.filename, bio.read(_ARCHIVE_ENTRY_READ_LIMIT + 1))
                        if chunk:
                            manifest_chunks.append(chunk)
                except Exception:
                    pass
            metadata: dict[str, Any] = {
                "archive": "7z",
                "entryCount": len(infos),
                "entries": entries,
                "uncompressedBytes": sum(info.uncompressed or 0 for info in infos),
            }
            if len(infos) > len(entries):
                metadata["entryListTruncated"] = True
            return metadata, "\n\n".join(manifest_chunks)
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
            entries = _prioritize_archive_names([info.filename for info in infos], _ARCHIVE_ENTRY_LIST_LIMIT)
            manifest_chunks: list[str] = []
            for info in infos:
                if info.is_dir() or not _is_manifest_entry(info.filename):
                    continue
                if info.file_size <= 0 or info.file_size > _ARCHIVE_ENTRY_READ_LIMIT:
                    continue
                try:
                    raw = archive.read(info)
                except Exception:
                    continue
                chunk = _format_manifest_chunk(info.filename, raw)
                if chunk:
                    manifest_chunks.append(chunk)
                if len(manifest_chunks) >= 2:
                    break
            metadata: dict[str, Any] = {
                "archive": "rar",
                "entryCount": len(infos),
                "entries": entries,
                "uncompressedBytes": sum(info.file_size for info in infos),
            }
            if len(infos) > len(entries):
                metadata["entryListTruncated"] = True
            return metadata, "\n\n".join(manifest_chunks)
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


def _render_pdf_page_image(
    path: str, page_index: int, warnings: list[str]
) -> tuple[Any | None, dict[str, Any] | None]:
    try:
        import pypdfium2 as pdfium  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("pypdfium2 is not installed; scanned PDF page preview skipped")
        return None, None

    document = None
    page = None
    try:
        document = pdfium.PdfDocument(path)
        page = document[page_index]
        width, height = page.get_size()
        scale = max(0.1, min(1.5, 1600 / max(width, height, 1)))
        bitmap = page.render(scale=scale)
        image = bitmap.to_pil()
        return image.copy(), _thumbnail(image)
    except Exception as exc:
        warnings.append(f"pdf page preview skipped: {exc}")
        return None, None
    finally:
        if page is not None:
            with suppress(Exception):
                page.close()
        if document is not None:
            with suppress(Exception):
                document.close()


def _parse_pdf(
    path: str, max_chars: int, warnings: list[str], *, light: bool = False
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

        if light:
            indices = [0] if pages > 0 else []
        else:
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
            rendered_img, preview = _render_pdf_page_image(path, 0, warnings)
            if preview:
                metadata["pagePreview"] = preview
            if rendered_img is not None:
                ocr_text = try_ocr(rendered_img, min(max_chars, 1_500), warnings)
                if ocr_text:
                    metadata["pdfOcrText"] = ocr_text
                    metadata["pdfTextExtracted"] = True
                    text = f"--- page 1 (OCR) ---\n{ocr_text}"
        return metadata, text[:max_chars]
    except Exception as exc:
        warnings.append(f"pdf parsing failed: {exc}")
        return {}, ""


def _parse_docx(
    path: str, max_chars: int, warnings: list[str], *, light: bool = False
) -> tuple[dict[str, Any], str]:
    try:
        import docx  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("python-docx is not installed; DOCX text extraction skipped")
        return {}, ""

    try:
        document = docx.Document(path)
        para_cap = 25 if light else 200
        table_cap = 2 if light else 5
        row_cap = 4 if light else 10
        paragraphs = [
            paragraph.text for paragraph in document.paragraphs[:para_cap] if paragraph.text
        ]
        table_lines: list[str] = []
        for table in document.tables[:table_cap]:
            for row in table.rows[:row_cap]:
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
    path: str, max_chars: int, warnings: list[str], *, light: bool = False
) -> tuple[dict[str, Any], str]:
    try:
        from openpyxl import load_workbook  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("openpyxl is not installed; XLSX text extraction skipped")
        return {}, ""

    workbook = None
    try:
        workbook = load_workbook(path, read_only=True, data_only=True)
        sheet_names = list(workbook.sheetnames)[: (2 if light else 20)]
        max_rows = 4 if light else 6
        previews: dict[str, list[list[str]]] = {}
        lines: list[str] = []
        for name in sheet_names:
            sheet = workbook[name]
            rows: list[list[str]] = []
            for row in sheet.iter_rows(
                min_row=1, max_row=max_rows, max_col=8, values_only=True
            ):
                cells = [_cell_text(value) for value in row]
                while cells and not cells[-1]:
                    cells.pop()
                if any(cells):
                    rows.append(cells)
                    lines.append(" | ".join(cell for cell in cells if cell))
            previews[name] = rows[:max_rows]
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
    path: str, max_chars: int, warnings: list[str], *, light: bool = False
) -> tuple[dict[str, Any], str]:
    try:
        from pptx import Presentation  # type: ignore[import-not-found]
    except ImportError:
        warnings.append("python-pptx is not installed; PPTX text extraction skipped")
        return {}, ""

    try:
        presentation = Presentation(path)
        slides = list(presentation.slides)[: (3 if light else 12)]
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


def _parse_image(
    path: str, max_chars: int, warnings: list[str], *, light: bool = False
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
            ocr_text = try_ocr(image, min(max_chars, 1_500), warnings)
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
    light: bool = False,
) -> tuple[dict[str, Any], str]:
    """Parse only by extension; never extract archives and never write files."""
    if extension in {".xlsx", ".xlsm"}:
        return _parse_xlsx(path, max_chars, warnings, light=light)
    if extension == ".pptx":
        return _parse_pptx(path, max_chars, warnings, light=light)
    if extension in {".odt", ".ods", ".odp"}:
        return _parse_odf(path, max_chars, warnings)
    if extension in {".zip", ".epub", ".jar", ".xpi"}:
        return _parse_zip(path, warnings)
    if extension == ".7z":
        return _parse_7z(path, warnings)
    if extension == ".rar":
        return _parse_rar(path, warnings)
    if extension == ".pdf":
        return _parse_pdf(path, max_chars, warnings, light=light)
    if extension == ".docx":
        return _parse_docx(path, max_chars, warnings, light=light)
    if extension in MEDIA_EXTENSIONS:
        return parse_media(path, extension, warnings, max_chars=max_chars)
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
        return _parse_image(path, max_chars, warnings, light=light)
    return {}, ""


def probe_pdf(
    path: str,
    *,
    start_page: int = 1,
    end_page: int | None = None,
    render_page: int | None = None,
    max_chars: int = 4_000,
) -> dict[str, Any]:
    from pypdf import PdfReader  # type: ignore[import-not-found]

    warnings: list[str] = []
    reader = PdfReader(path)
    pages = len(reader.pages)
    if reader.is_encrypted:
        reader.decrypt("")

    start = max(1, start_page)
    end = min(pages, end_page if end_page is not None else min(pages, start + 4))
    chunks: list[str] = []
    for one_based in range(start, end + 1):
        try:
            text = reader.pages[one_based - 1].extract_text() or ""
        except Exception as exc:
            warnings.append(f"page {one_based} skipped: {exc}")
            continue
        if text.strip():
            chunks.append(f"--- page {one_based} ---\n{text.strip()}")

    result: dict[str, Any] = {
        "pdfPages": pages,
        "range": [start, end] if pages > 0 and end >= start else [],
        "text": "\n\n".join(chunks)[:max_chars],
        "warnings": warnings,
    }
    if render_page is not None and 1 <= render_page <= pages:
        rendered_img, preview = _render_pdf_page_image(path, render_page - 1, warnings)
        if preview:
            result["pagePreview"] = preview
        if rendered_img is not None and not result["text"]:
            ocr_text = try_ocr(rendered_img, max_chars, warnings)
            if ocr_text:
                result["text"] = f"--- page {render_page} (OCR) ---\n{ocr_text}"[:max_chars]
    return result


def probe_office(
    path: str,
    *,
    sheet_name: str | None = None,
    slide_start: int = 1,
    slide_end: int | None = None,
    start_paragraph: int = 1,
    max_paragraphs: int = 80,
    max_chars: int = 4_000,
) -> dict[str, Any]:
    ext = os.path.splitext(path)[1].lower()
    if ext in {".xlsx", ".xlsm"}:
        from openpyxl import load_workbook  # type: ignore[import-not-found]

        workbook = load_workbook(path, read_only=True, data_only=True)
        try:
            names = list(workbook.sheetnames)
            selected = [sheet_name] if sheet_name and sheet_name in workbook.sheetnames else names[:5]
            lines: list[str] = []
            for name in selected:
                sheet = workbook[name]
                lines.append(f"=== sheet: {name} ===")
                for row in sheet.iter_rows(min_row=1, max_row=40, max_col=12, values_only=True):
                    cells = [_cell_text(v) for v in row]
                    while cells and not cells[-1]:
                        cells.pop()
                    if any(cells):
                        lines.append(" | ".join(c for c in cells if c))
            return {
                "kind": "xlsx",
                "sheetNames": names,
                "selectedSheets": selected,
                "text": "\n".join(lines)[:max_chars],
            }
        finally:
            workbook.close()

    if ext == ".pptx":
        from pptx import Presentation  # type: ignore[import-not-found]

        presentation = Presentation(path)
        total = len(presentation.slides)
        start = max(1, slide_start)
        end = min(total, slide_end if slide_end is not None else min(total, start + 9))
        lines = []
        for idx in range(start, end + 1):
            slide = presentation.slides[idx - 1]
            title_shape = slide.shapes.title
            title = (
                title_shape.text.strip()
                if title_shape is not None and title_shape.has_text_frame
                else ""
            )
            body = [
                shape.text.strip()
                for shape in slide.shapes
                if shape != title_shape and getattr(shape, "has_text_frame", False) and shape.text.strip()
            ]
            lines.append(f"--- slide {idx}: {title or '(untitled)'} ---")
            lines.extend(body[:12])
        return {
            "kind": "pptx",
            "slideCount": total,
            "range": [start, end] if total > 0 and end >= start else [],
            "text": "\n".join(lines)[:max_chars],
        }

    if ext == ".docx":
        import docx  # type: ignore[import-not-found]

        document = docx.Document(path)
        all_paras = [p.text for p in document.paragraphs if p.text.strip()]
        start_idx = max(0, start_paragraph - 1)
        count = max(1, min(200, max_paragraphs))
        selected_paras = all_paras[start_idx : start_idx + count]
        return {
            "kind": "docx",
            "paragraphCount": len(all_paras),
            "range": [start_idx + 1, start_idx + len(selected_paras)],
            "text": "\n".join(selected_paras)[:max_chars],
        }

    if ext in {".odt", ".ods", ".odp"}:
        warnings: list[str] = []
        meta, text = _parse_odf(path, max_chars, warnings)
        return {"kind": ext.lstrip("."), "metadata": meta, "text": text, "warnings": warnings}

    raise ValueError(f"Unsupported office extension for probe_office: {ext}")


def probe_archive(
    path: str, *, entry: str | None = None, max_chars: int = 5_000
) -> dict[str, Any]:
    ext = os.path.splitext(path)[1].lower()
    if ext in {".zip", ".epub", ".jar", ".xpi"}:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
            if not entry:
                return {
                    "archive": "zip",
                    "entryCount": len(infos),
                    "entries": _prioritize_archive_names([info.filename for info in infos], 200),
                }
            matched = next(
                (i for i in infos if i.filename == entry or i.filename.endswith(f"/{entry}")),
                None,
            )
            if matched is None:
                raise KeyError(f"Entry not found: {entry}")
            if matched.file_size > 512 * 1024:
                raise ValueError("Archive entry exceeds 512 KB preview limit")
            with archive.open(matched) as handle:
                raw = handle.read(512 * 1024 + 1)
            if b"\x00" in raw[:2000]:
                raise ValueError("Binary archive entry cannot be previewed as text")
            return {
                "archive": "zip",
                "entry": matched.filename,
                "text": _decode_text(raw)[:max_chars],
            }

    if ext == ".7z":
        import py7zr  # type: ignore[import-not-found]
        import py7zr.io  # type: ignore[import-not-found]

        with py7zr.SevenZipFile(path, mode="r") as archive:
            infos = archive.list()
            if not entry:
                return {
                    "archive": "7z",
                    "entryCount": len(infos),
                    "entries": _prioritize_archive_names([info.filename for info in infos], 200),
                }
            matched = next(
                (i for i in infos if i.filename == entry or i.filename.endswith(f"/{entry}")),
                None,
            )
            if matched is None:
                raise KeyError(f"Entry not found: {entry}")
            if (matched.uncompressed or 0) > 512 * 1024:
                raise ValueError("Archive entry exceeds 512 KB preview limit")
            factory = py7zr.io.BytesIOFactory(limit=512 * 1024)
            archive.extract(targets=[matched.filename], factory=factory)
            bio = factory.products.get(matched.filename)
            if bio is None:
                raise KeyError(f"Could not read entry: {matched.filename}")
            raw = bio.read(512 * 1024 + 1)
            if b"\x00" in raw[:2000]:
                raise ValueError("Binary archive entry cannot be previewed as text")
            return {
                "archive": "7z",
                "entry": matched.filename,
                "text": _decode_text(raw)[:max_chars],
            }

    if ext == ".rar":
        import rarfile  # type: ignore[import-not-found]

        with rarfile.RarFile(path) as archive:
            infos = archive.infolist()
            if not entry:
                return {
                    "archive": "rar",
                    "entryCount": len(infos),
                    "entries": _prioritize_archive_names([info.filename for info in infos], 200),
                }
            matched = next(
                (i for i in infos if i.filename == entry or i.filename.endswith(f"/{entry}")),
                None,
            )
            if matched is None:
                raise KeyError(f"Entry not found: {entry}")
            if matched.file_size > 512 * 1024:
                raise ValueError("Archive entry exceeds 512 KB preview limit")
            raw = archive.read(matched)
            if b"\x00" in raw[:2000]:
                raise ValueError("Binary archive entry cannot be previewed as text")
            return {
                "archive": "rar",
                "entry": matched.filename,
                "text": _decode_text(raw)[:max_chars],
            }

    raise ValueError(f"Unsupported archive extension: {ext}")


def probe_image(path: str, *, ocr: bool = True, max_chars: int = 2_500) -> dict[str, Any]:
    from PIL import ExifTags, Image  # type: ignore[import-not-found]

    warnings: list[str] = []
    with Image.open(path) as image:
        metadata: dict[str, Any] = {
            "imageWidth": image.width,
            "imageHeight": image.height,
            "imageFormat": image.format,
        }
        exif = image.getexif()
        if exif:
            metadata["exif"] = {
                ExifTags.TAGS.get(key, str(key)): value
                for key, value in list(exif.items())[:50]
            }
        ocr_text = try_ocr(image, max_chars, warnings) if ocr else ""
        return {
            "metadata": metadata,
            "ocrText": ocr_text,
            "warnings": warnings,
        }


__all__ = [
    "parse_by_extension",
    "probe_archive",
    "probe_image",
    "probe_media",
    "probe_office",
    "probe_pdf",
]
