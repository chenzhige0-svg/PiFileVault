from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence

from .core import build_profile


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="extractor",
        description="Read-only file profile extractor for PiFileVault",
    )
    parser.add_argument("file", help="absolute or relative path to one regular file")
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
    args = parser.parse_args(argv)

    try:
        profile = build_profile(
            args.file,
            max_preview_chars=max(0, args.max_preview),
            known_sha256=args.sha256,
        )
    except Exception as exc:  # errors go to stderr; stdout stays machine-readable
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

    print(json.dumps(profile, ensure_ascii=False, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
