from __future__ import annotations

import hashlib
import json
import mimetypes
import os
from typing import Any

from .parsers import parse_by_extension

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
    }
    parsed_metadata, parsed_text = parse_by_extension(
        absolute,
        extension,
        max_chars=max_preview_chars,
        warnings=warnings,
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


def profile_json(
    path: str,
    max_preview_chars: int = 2000,
    known_sha256: str | None = None,
) -> str:
    profile = build_profile(path, max_preview_chars=max_preview_chars, known_sha256=known_sha256)
    return json.dumps(profile, ensure_ascii=False, separators=(",", ":"))
