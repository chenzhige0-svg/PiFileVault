# Extractor sidecar

Read-only Python helper. It prints exactly one JSON line (a `FileProfile`) to
stdout and diagnostics to stderr.

```powershell
uv run --project workers/extractor extractor .\some-file.pdf
# or, without installing the console script:
python workers/extractor/src/extractor/cli.py .\some-file.pdf
```

## Guarantees

- Opens files with `rb` only; never writes, renames or deletes.
- Hashes in 1 MiB chunks.
- Reads at most `--max-preview` characters for text preview.
- Default dependencies cover PDF, DOCX, XLSX, PPTX, ODF, ZIP/7z/RAR and images;
  every parser still imports lazily and a missing package only adds a warning.
- Archives are never extracted to disk. ZIP reads its central directory plus a
  few small manifest files (`README`, `package.json`, `pyproject.toml`, ...).
  7z/RAR only list entries, so there is no zip-slip or zip-bomb write path.
- PDF text comes from the first and last three pages. A scanned PDF without a
  text layer is marked `scannedPdf` and its first page is rendered as a JPEG
  thumbnail (`pagePreview`) for a vision-capable router.
- XLSX previews sheet names and the first rows; PPTX previews slide titles and
  body text; ODF reads `content.xml` directly.
- Images return dimensions, EXIF and a max-768px JPEG thumbnail
  (`imagePreview`) used by the vision router.

## Optional OCR

```powershell
uv sync --project workers/extractor --extra ocr
```

OCR additionally needs the `tesseract` binary on `PATH`. It is off unless that
binary exists; set `PIFV_OCR_LANG` (default `eng`) to choose languages.
