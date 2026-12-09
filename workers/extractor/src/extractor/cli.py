from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence

from .core import build_profile, handle_serve_request


def _configure_stdio_utf8() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")


def _run_serve_loop() -> int:
    _configure_stdio_utf8()
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            payload = json.loads(line)
            if not isinstance(payload, dict):
                raise ValueError("Request must be a JSON object")
            req_id = payload.get("id")
            result = handle_serve_request(payload)
            response = {"id": req_id, "ok": True, "result": result}
        except Exception as exc:
            response = {"id": req_id, "ok": False, "error": str(exc)}
        print(json.dumps(response, ensure_ascii=False, separators=(",", ":")), flush=True)
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="extractor",
        description="Read-only file profile extractor for PiFileVault",
    )
    parser.add_argument("file", nargs="?", help="absolute or relative path to one regular file")
    parser.add_argument(
        "--serve",
        action="store_true",
        help="run as a persistent JSONL sidecar worker reading requests from stdin",
    )
    parser.add_argument(
        "--max-preview",
        type=int,
        default=2000,
        help="maximum preview characters (default: 2000)",
    )
    parser.add_argument(
        "--sha256",
        default=None,
        help="hash already computed by the caller; skips a full re-read",
    )
    parser.add_argument(
        "--light",
        action="store_true",
        help="run fast first-page/minimal preview extraction",
    )
    args = parser.parse_args(argv)

    if args.serve:
        return _run_serve_loop()

    if not args.file:
        parser.error("the following arguments are required: file (unless --serve is passed)")

    _configure_stdio_utf8()
    try:
        profile = build_profile(
            args.file,
            max_preview_chars=max(0, args.max_preview),
            known_sha256=args.sha256,
            light=args.light,
        )
    except Exception as exc:  # errors go to stderr; stdout stays machine-readable
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    print(json.dumps(profile, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
