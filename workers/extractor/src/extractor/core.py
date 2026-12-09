from __future__ import annotations

import hashlib
import json
import mimetypes
import os
from typing import Any

from .parsers import (
    parse_by_extension,
    probe_archive,
    probe_image,
    probe_media,
    probe_office,
    probe_pdf,
)

CHUNK_SIZE = 1024 * 1024
TEXT_EXTENSIONS = {
    ".txt",
    ".md",
    ".markdown",
    ".rst",
    ".log",
    ".org",
    ".csv",
    ".json",
    ".yaml",
    ".yml",
    ".xml",
    ".html",
    ".htm",
    ".css",
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".py",
    ".rs",
    ".go",
    ".java",
    ".kt",
    ".c",
    ".cpp",
    ".h",
    ".hpp",
    ".cs",
    ".rb",
    ".php",
    ".sh",
    ".ps1",
    ".sql",
    ".toml",
    ".ini",
    ".cfg",
    ".conf",
}


def sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK_SIZE), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _decode_text(raw: bytes) -> str:
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="replace")
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="replace")
    return raw.decode("utf-8-sig", errors="replace")


def read_preview(path: str, max_chars: int, warnings: list[str]) -> str:
    if max_chars <= 0:
        return ""
    limit = max(4096, max_chars * 4)
    try:
        with open(path, "rb") as handle:
            raw = handle.read(limit)
    except OSError as exc:
        warnings.append(f"preview read failed: {exc}")
        return ""
    text = _decode_text(raw).replace("\x00", "")
    return text[:max_chars]


def is_text_like(path: str, mime: str) -> bool:
    extension = os.path.splitext(path)[1].lower()
    if extension in TEXT_EXTENSIONS:
        return True
    return mime.startswith("text/") or mime in {
        "application/json",
        "application/yaml",
        "application/xml",
        "application/javascript",
    }


def _json_safe(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    if isinstance(value, dict):
        return {str(key): _json_safe(item) for key, item in list(value.items())[:100]}
    if isinstance(value, (list, tuple, set)):
        return [_json_safe(item) for item in list(value)[:100]]
    return str(value)


def build_profile(
    path: str,
    max_preview_chars: int = 2000,
    known_sha256: str | None = None,
    *,
    light: bool = False,
) -> dict[str, Any]:
    """Return a FileProfile-shaped dict without writing anything to disk."""
    absolute = os.path.abspath(path)
    if not os.path.isfile(absolute):
        raise FileNotFoundError(f"Not a regular file: {absolute}")

    stat = os.stat(absolute)
    name = os.path.basename(absolute)
    extension = os.path.splitext(name)[1].lower()
    mime, _encoding = mimetypes.guess_type(name)
    mime = mime or "application/octet-stream"

    warnings: list[str] = []
    text_preview = read_preview(absolute, max_preview_chars, warnings) if is_text_like(absolute, mime) else ""

    metadata: dict[str, Any] = {
        "sizeBytes": stat.st_size,
        "mtime": stat.st_mtime,
        "light": light,
    }
    parsed_metadata, parsed_text = parse_by_extension(
        absolute,
        extension,
        max_chars=max_preview_chars,
        warnings=warnings,
        light=light,
    )
    metadata.update(parsed_metadata)
    if parsed_text:
        combined = f"{text_preview}\n{parsed_text}".strip()
        text_preview = combined[:max_preview_chars]

    return {
        "path": absolute,
        "name": name,
        "ext": extension,
        "mime": mime,
        "size": stat.st_size,
        "sha256": known_sha256 or sha256_file(absolute),
        "textPreview": text_preview,
        "metadata": _json_safe(metadata),
        "warnings": warnings,
    }


def handle_serve_request(payload: dict[str, Any]) -> dict[str, Any]:
    """Handle one JSONL request in `--serve` mode without mutating disk."""
    op = str(payload.get("op") or "extract")
    file_path = payload.get("path")
    if not isinstance(file_path, str) or not file_path.strip():
        raise ValueError("Missing 'path' in sidecar request")
    absolute = os.path.abspath(file_path)
    if not os.path.isfile(absolute):
        raise FileNotFoundError(f"Not a regular file: {absolute}")

    if op == "extract":
        max_preview = int(payload.get("maxPreviewChars", 2000))
        sha256 = payload.get("sha256")
        light = bool(payload.get("light", False))
        return build_profile(
            absolute,
            max_preview_chars=max(0, max_preview),
            known_sha256=sha256 if isinstance(sha256, str) and sha256 else None,
            light=light,
        )

    if op == "probe_pdf":
        return _json_safe(
            probe_pdf(
                absolute,
                start_page=int(payload.get("startPage", 1)),
                end_page=int(payload["endPage"]) if payload.get("endPage") is not None else None,
                render_page=int(payload["renderPage"]) if payload.get("renderPage") is not None else None,
                max_chars=min(20_000, max(100, int(payload.get("maxChars", 4_000)))),
            )
        )

    if op == "probe_office":
        return _json_safe(
            probe_office(
                absolute,
                sheet_name=str(payload["sheetName"]) if payload.get("sheetName") else None,
                slide_start=int(payload.get("slideStart", 1)),
                slide_end=int(payload["slideEnd"]) if payload.get("slideEnd") is not None else None,
                start_paragraph=int(payload.get("startParagraph", 1)),
                max_paragraphs=int(payload.get("maxParagraphs", 80)),
                max_chars=min(20_000, max(100, int(payload.get("maxChars", 4_000)))),
            )
        )

    if op == "probe_archive":
        entry = payload.get("entry")
        return _json_safe(
            probe_archive(
                absolute,
                entry=str(entry) if isinstance(entry, str) and entry else None,
                entry_offset=max(0, int(payload.get("entryOffset", 0))),
                max_chars=min(20_000, max(100, int(payload.get("maxChars", 5_000)))),
            )
        )

    if op == "probe_image":
        return _json_safe(
            probe_image(
                absolute,
                ocr=bool(payload.get("ocr", True)),
                max_chars=min(20_000, max(100, int(payload.get("maxChars", 2_500)))),
            )
        )

    if op == "probe_media":
        return _json_safe(
            probe_media(
                absolute,
                max_chars=min(20_000, max(100, int(payload.get("maxChars", 2_000)))),
            )
        )

    raise ValueError(f"Unknown sidecar operation: {op}")


def profile_json(
    path: str,
    max_preview_chars: int = 2000,
    known_sha256: str | None = None,
) -> str:
    profile = build_profile(path, max_preview_chars=max_preview_chars, known_sha256=known_sha256)
    return json.dumps(profile, ensure_ascii=False, separators=(",", ":"))
