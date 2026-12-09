from __future__ import annotations

import atexit
import base64
import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import threading

from extractor.optional_deps import PilImage, load_pytesseract, load_rapidocr

# Persistent PowerShell WinRT worker script (base64 PNG -> Windows.Media.Ocr).
_WIN_OCR_PS_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRtOp {
  param($Op, [Type]$ResultType)
  $method = $asTaskGeneric.MakeGenericMethod($ResultType)
  $task = $method.Invoke($null, @($Op))
  $task.Wait()
  return $task.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  if ($langs.Count -gt 0) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0])
  }
}

if ($null -eq $engine) {
  [Console]::Out.WriteLine((@{ ok = $false; ready = $false; error = 'No Windows OCR language pack available' } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  exit 0
}

[Console]::Out.WriteLine((@{ ok = $true; ready = $true } | ConvertTo-Json -Compress))
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = $null
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req.id
    if ($req.cmd -eq 'quit') {
      [Console]::Out.WriteLine((@{ id = $reqId; ok = $true } | ConvertTo-Json -Compress))
      [Console]::Out.Flush()
      break
    }
    $bytes = [Convert]::FromBase64String([string]$req.pngB64)
    $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    try {
      $writer = [Windows.Storage.Streams.DataWriter]::new($stream)
      $writer.WriteBytes($bytes)
      Await-WinRtOp ($writer.StoreAsync()) ([UInt32]) | Out-Null
      $stream.Seek(0)
      $decoder = Await-WinRtOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bitmap = Await-WinRtOp ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      try {
        $result = Await-WinRtOp ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        [Console]::Out.WriteLine((@{ id = $reqId; ok = $true; text = [string]$result.Text } | ConvertTo-Json -Compress))
      } finally {
        $bitmap.Dispose()
      }
    } finally {
      $stream.Dispose()
    }
  } catch {
    [Console]::Out.WriteLine((@{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
  [Console]::Out.Flush()
}
"""


class _WinOcrWorker:
    """Persistent lazy PowerShell Windows.Media.Ocr worker to avoid per-file cold starts."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[str] | None = None
        self._unavailable = False
        self._next_id = 1

    def _ensure_started(self) -> subprocess.Popen[str] | None:
        if self._unavailable:
            return None
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        ps_cmd = shutil.which(os.environ.get("PIFV_POWERSHELL", "powershell.exe"))
        if not ps_cmd:
            self._unavailable = True
            return None

        encoded = base64.b64encode(_WIN_OCR_PS_SCRIPT.encode("utf-16-le")).decode("ascii")
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            proc = subprocess.Popen(
                [
                    ps_cmd,
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-EncodedCommand",
                    encoded,
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=creationflags,
            )
        except Exception:
            self._unavailable = True
            return None

        if proc.stdout is None or proc.stdin is None:
            self.close()
            self._unavailable = True
            return None

        ready_line = proc.stdout.readline()
        if not ready_line:
            if proc.stderr:
                proc.stderr.read()
            proc.kill()
            self._unavailable = True
            return None
        try:
            ready = json.loads(ready_line)
        except Exception:
            proc.kill()
            self._unavailable = True
            return None
        if not ready.get("ready"):
            proc.kill()
            self._unavailable = True
            return None

        self._proc = proc
        return proc

    def recognize(self, image: PilImage) -> str:
        buf = io.BytesIO()
        rgb = image.convert("RGB") if getattr(image, "mode", None) not in ("RGB", "L") else image
        # Upscale small low-res screenshots slightly so Windows OCR tracks characters reliably.
        if rgb.width < 120 or rgb.height < 40:
            scale = max(2, min(4, 160 // max(1, min(rgb.width, rgb.height))))
            rgb = rgb.resize((rgb.width * scale, rgb.height * scale))
        rgb.save(buf, format="PNG")
        b64 = base64.b64encode(buf.getvalue()).decode("ascii")

        with self._lock:
            proc = self._ensure_started()
            if proc is None or proc.stdin is None or proc.stdout is None:
                return ""
            req_id = self._next_id
            self._next_id += 1
            try:
                proc.stdin.write(json.dumps({"id": req_id, "pngB64": b64}) + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                if not line:
                    self.close()
                    return ""
                resp = json.loads(line)
                if resp.get("ok") and isinstance(resp.get("text"), str):
                    return resp["text"].strip()
            except Exception:
                self.close()
            return ""

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is not None and proc.poll() is None:
            try:
                if proc.stdin:
                    proc.stdin.write(json.dumps({"id": 0, "cmd": "quit"}) + "\n")
                    proc.stdin.flush()
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.terminate()
                proc.wait(timeout=1.0)
            except Exception:
                with contextlib.suppress(Exception):
                    proc.kill()


_win_ocr_worker = _WinOcrWorker()
atexit.register(_win_ocr_worker.close)


def _is_trivial_image(image: PilImage) -> bool:
    """Skip uniform/solid-color tiny images (e.g. blank test stubs) without invoking OCR."""
    try:
        if getattr(image, "width", 0) < 16 or getattr(image, "height", 0) < 16:
            return True
        extrema = image.getextrema()
        if isinstance(extrema, tuple) and extrema:
            if isinstance(extrema[0], tuple):
                return all(lo == hi for lo, hi in extrema)
            if len(extrema) == 2 and extrema[0] == extrema[1]:
                return True
    except Exception:
        return False
    return False


def try_ocr(image: PilImage, max_chars: int, warnings: list[str]) -> str:
    """Runs local OCR via Tesseract -> rapidocr -> persistent Windows.Media.Ocr worker."""
    if os.environ.get("PIFV_DISABLE_OCR") == "1":
        return ""
    if _is_trivial_image(image):
        return ""

    # 1. Fast path: pytesseract + tesseract binary
    if shutil.which(os.environ.get("TESSERACT_CMD", "tesseract")):
        try:
            pytesseract = load_pytesseract()
            language = os.environ.get("PIFV_OCR_LANG", "eng")
            text = pytesseract.image_to_string(image, lang=language, timeout=10).strip()
            if text:
                return text[:max_chars]
        except Exception as exc:
            warnings.append(f"tesseract OCR skipped: {exc}")

    # 2. Optional local ONNX OCR if installed
    try:
        rapid_ocr = load_rapidocr()
        engine = rapid_ocr()
        result, _ = engine(image)
        if result:
            text = "\n".join(str(item[1]) for item in result if len(item) >= 2 and item[1]).strip()
            if text:
                return text[:max_chars]
    except ImportError:
        pass
    except Exception as exc:
        warnings.append(f"rapidocr skipped: {exc}")

    # 3. Persistent Windows.Media.Ocr worker (zero per-file PowerShell cold-start)
    if sys.platform == "win32" and os.environ.get("PIFV_WIN_OCR", "1") != "0":
        text = _win_ocr_worker.recognize(image)
        if text:
            return text[:max_chars]

    return ""
