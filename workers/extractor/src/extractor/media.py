from __future__ import annotations

import contextlib
import json
import os
import shutil
import struct
import subprocess
from typing import Any

AUDIO_EXTENSIONS = {
    ".mp3",
    ".wav",
    ".flac",
    ".aac",
    ".ogg",
    ".opus",
    ".m4a",
    ".wma",
    ".aiff",
}

VIDEO_EXTENSIONS = {
    ".mp4",
    ".m4v",
    ".mov",
    ".mkv",
    ".webm",
    ".avi",
    ".flv",
    ".wmv",
    ".ts",
}

MEDIA_EXTENSIONS = AUDIO_EXTENSIONS | VIDEO_EXTENSIONS


def _clean_text(value: str) -> str:
    return value.replace("\x00", "").strip()


def _decode_id3_string(payload: bytes) -> str:
    if not payload:
        return ""
    enc = payload[0]
    raw = payload[1:]
    try:
        if enc == 0:
            text = raw.split(b"\x00", 1)[0].decode("latin-1", errors="replace")
        elif enc == 1:
            text = raw.decode("utf-16", errors="replace")
        elif enc == 2:
            text = raw.decode("utf-16-be", errors="replace")
        elif enc == 3:
            text = raw.decode("utf-8", errors="replace")
        else:
            text = payload.decode("utf-8", errors="replace")
    except Exception:
        return ""
    return _clean_text(text.split("\x00", 1)[0])


def _synchsafe_to_int(b: bytes) -> int:
    if len(b) < 4:
        return 0
    return ((b[0] & 0x7F) << 21) | ((b[1] & 0x7F) << 14) | ((b[2] & 0x7F) << 7) | (b[3] & 0x7F)


def _parse_mp3(path: str, file_size: int) -> dict[str, Any]:
    meta: dict[str, Any] = {"audioCodec": "mp3", "audioTracks": 1}
    tags: dict[str, str] = {}
    audio_offset = 0

    with open(path, "rb") as f:
        header = f.read(10)
        if len(header) == 10 and header[:3] == b"ID3":
            version = header[3]
            tag_size = _synchsafe_to_int(header[6:10])
            audio_offset = min(file_size, 10 + tag_size)
            tag_bytes = f.read(min(tag_size, 256 * 1024))
            pos = 0
            # Skip extended header if flagged
            if (header[5] & 0x40) and len(tag_bytes) >= 4:
                ext_size = (
                    _synchsafe_to_int(tag_bytes[:4])
                    if version >= 4
                    else struct.unpack(">I", tag_bytes[:4])[0]
                )
                pos = ext_size if version >= 4 else ext_size + 4

            frame_map = {
                "TIT2": "title",
                "TPE1": "artist",
                "TALB": "album",
                "TYER": "date",
                "TDRC": "date",
                "TCON": "genre",
                "TRCK": "track",
            }
            while version in (3, 4) and pos + 10 <= len(tag_bytes):
                fid = tag_bytes[pos : pos + 4]
                if fid == b"\x00\x00\x00\x00":
                    break
                fsize = (
                    _synchsafe_to_int(tag_bytes[pos + 4 : pos + 8])
                    if version >= 4
                    else struct.unpack(">I", tag_bytes[pos + 4 : pos + 8])[0]
                )
                if fsize <= 0 or pos + 10 + fsize > len(tag_bytes):
                    break
                fid_str = fid.decode("ascii", errors="ignore")
                if fid_str in frame_map and frame_map[fid_str] not in tags:
                    val = _decode_id3_string(tag_bytes[pos + 10 : pos + 10 + fsize])
                    if val:
                        tags[frame_map[fid_str]] = val
                pos += 10 + fsize

        # Scan for first MPEG audio frame header to infer bitrate & sample rate.
        f.seek(audio_offset)
        chunk = f.read(64 * 1024)
        bitrates_v1_l3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
        rates_v1 = [44100, 48000, 32000, 0]
        for idx in range(max(0, len(chunk) - 4)):
            b1, b2, b3, b4 = chunk[idx], chunk[idx + 1], chunk[idx + 2], chunk[idx + 3]
            if b1 == 0xFF and (b2 & 0xE0) == 0xE0:
                ver_bits = (b2 >> 3) & 0x03
                layer = (b2 >> 1) & 0x03
                br_idx = (b3 >> 4) & 0x0F
                sr_idx = (b3 >> 2) & 0x03
                ch_mode = (b4 >> 6) & 0x03
                if ver_bits == 3 and layer == 1 and 0 < br_idx < 15 and sr_idx < 3:
                    kbps = bitrates_v1_l3[br_idx]
                    sr = rates_v1[sr_idx]
                    channels = 1 if ch_mode == 3 else 2
                    meta["bitRate"] = kbps * 1000
                    meta["sampleRateHz"] = sr
                    meta["channels"] = channels
                    audio_bytes = max(0, file_size - audio_offset)
                    if kbps > 0 and audio_bytes > 0:
                        meta["durationSec"] = round((audio_bytes * 8) / (kbps * 1000), 2)
                    break

        if not tags and file_size >= 128:
            f.seek(file_size - 128)
            tail = f.read(128)
            if tail[:3] == b"TAG":
                t = _clean_text(tail[3:33].decode("latin-1", errors="replace"))
                a = _clean_text(tail[33:63].decode("latin-1", errors="replace"))
                al = _clean_text(tail[63:93].decode("latin-1", errors="replace"))
                yr = _clean_text(tail[93:97].decode("latin-1", errors="replace"))
                if t:
                    tags["title"] = t
                if a:
                    tags["artist"] = a
                if al:
                    tags["album"] = al
                if yr:
                    tags["date"] = yr

    if tags:
        meta["tags"] = tags
    return meta


def _parse_flac(path: str) -> dict[str, Any]:
    meta: dict[str, Any] = {"audioCodec": "flac", "audioTracks": 1}
    tags: dict[str, str] = {}
    with open(path, "rb") as f:
        if f.read(4) != b"fLaC":
            return meta
        for _ in range(16):
            hdr = f.read(4)
            if len(hdr) < 4:
                break
            is_last = bool(hdr[0] & 0x80)
            block_type = hdr[0] & 0x7F
            length = int.from_bytes(hdr[1:4], "big")
            payload = f.read(min(length, 256 * 1024))
            if len(payload) < min(length, 256 * 1024):
                break
            if block_type == 0 and len(payload) >= 18:
                sr = (payload[10] << 12) | (payload[11] << 4) | (payload[12] >> 4)
                channels = ((payload[12] >> 1) & 0x07) + 1
                total_samples = ((payload[13] & 0x0F) << 32) | int.from_bytes(payload[14:18], "big")
                if sr > 0:
                    meta["sampleRateHz"] = sr
                    meta["channels"] = channels
                    if total_samples > 0:
                        meta["durationSec"] = round(total_samples / sr, 2)
            elif block_type == 4 and len(payload) >= 8:
                pos = 0
                vendor_len = struct.unpack_from("<I", payload, pos)[0]
                pos += 4 + vendor_len
                if pos + 4 <= len(payload):
                    count = struct.unpack_from("<I", payload, pos)[0]
                    pos += 4
                    for _ in range(min(count, 64)):
                        if pos + 4 > len(payload):
                            break
                        entry_len = struct.unpack_from("<I", payload, pos)[0]
                        pos += 4
                        if pos + entry_len > len(payload):
                            break
                        item = payload[pos : pos + entry_len].decode("utf-8", errors="replace")
                        pos += entry_len
                        if "=" in item:
                            k, v = item.split("=", 1)
                            kl = k.strip().lower()
                            if (
                                kl in {"title", "artist", "album", "date", "genre", "tracknumber"}
                                and v.strip()
                            ):
                                key = "track" if kl == "tracknumber" else kl
                                tags[key] = _clean_text(v)
            if length > len(payload):
                f.seek(length - len(payload), os.SEEK_CUR)
            if is_last:
                break
    if tags:
        meta["tags"] = tags
    return meta


def _parse_riff(path: str) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    tags: dict[str, str] = {}
    with open(path, "rb") as f:
        header = f.read(12)
        if len(header) < 12 or header[:4] != b"RIFF":
            return meta
        form = header[8:12]
        bytes_per_sec = 0
        pos = 12
        for _ in range(64):
            f.seek(pos)
            chunk_hdr = f.read(8)
            if len(chunk_hdr) < 8:
                break
            cid = chunk_hdr[:4]
            csize = struct.unpack("<I", chunk_hdr[4:8])[0]
            if form == b"WAVE" and cid == b"fmt " and csize >= 16:
                fmt = f.read(16)
                channels, sample_rate, bytes_per_sec = struct.unpack("<HII", fmt[2:12])
                meta["audioCodec"] = "pcm"
                meta["audioTracks"] = 1
                meta["channels"] = channels
                meta["sampleRateHz"] = sample_rate
                if bytes_per_sec > 0:
                    meta["bitRate"] = bytes_per_sec * 8
            elif form == b"WAVE" and cid == b"data" and bytes_per_sec > 0:
                meta["durationSec"] = round(csize / bytes_per_sec, 2)
                break
            elif form == b"AVI " and cid == b"avih" and csize >= 40:
                avih = f.read(40)
                us_per_frame, _, _, _, total_frames, _, _, _, width, height = struct.unpack("<10I", avih)
                meta["width"] = width
                meta["height"] = height
                meta["videoTracks"] = 1
                if us_per_frame > 0 and total_frames > 0:
                    meta["durationSec"] = round((total_frames * us_per_frame) / 1_000_000, 2)
            elif cid == b"LIST" and csize >= 4 and csize <= 64 * 1024:
                ltype = f.read(4)
                if ltype == b"INFO":
                    info_data = f.read(csize - 4)
                    ipos = 0
                    info_map = {"INAM": "title", "IART": "artist", "ICRD": "date", "IGNR": "genre"}
                    while ipos + 8 <= len(info_data):
                        sub_id = info_data[ipos : ipos + 4].decode("ascii", errors="ignore")
                        sub_len = struct.unpack("<I", info_data[ipos + 4 : ipos + 8])[0]
                        val = _clean_text(
                            info_data[ipos + 8 : ipos + 8 + sub_len].decode("utf-8", errors="replace")
                        )
                        if sub_id in info_map and val:
                            tags[info_map[sub_id]] = val
                        ipos += 8 + sub_len + (sub_len & 1)
            pos += 8 + csize + (csize & 1)
            if pos <= 12:
                break
    if tags:
        meta["tags"] = tags
    return meta


def _parse_mp4(path: str, file_size: int) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    tags: dict[str, str] = {}

    def walk_boxes(f: Any, start: int, end: int, depth: int = 0) -> None:
        if depth > 6:
            return
        pos = start
        while pos + 8 <= end:
            f.seek(pos)
            hdr = f.read(8)
            if len(hdr) < 8:
                break
            size = struct.unpack(">I", hdr[:4])[0]
            btype = hdr[4:8]
            hdr_len = 8
            if size == 1:
                ext_hdr = f.read(8)
                if len(ext_hdr) < 8:
                    break
                size = struct.unpack(">Q", ext_hdr)[0]
                hdr_len = 16
            elif size == 0:
                size = end - pos
            if size < hdr_len or pos + size > end + 8:
                break
            box_end = min(end, pos + size)
            payload_start = pos + hdr_len

            if btype in (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"udta", b"ilst"):
                walk_boxes(f, payload_start, box_end, depth + 1)
            elif btype == b"meta":
                walk_boxes(f, min(box_end, payload_start + 4), box_end, depth + 1)
            elif btype == b"mvhd":
                data = f.read(32)
                if len(data) >= 20:
                    ver = data[0]
                    if ver == 0 and len(data) >= 20:
                        timescale, duration = struct.unpack(">II", data[12:20])
                    elif ver == 1 and len(data) >= 32:
                        timescale, duration = struct.unpack(">IQ", data[20:32])
                    else:
                        timescale, duration = 0, 0
                    if timescale > 0 and duration > 0:
                        meta["durationSec"] = round(duration / timescale, 2)
            elif btype == b"tkhd":
                data = f.read(96)
                if len(data) >= 84:
                    ver = data[0]
                    off = 76 if ver == 0 else 88
                    if len(data) >= off + 8:
                        w = struct.unpack(">I", data[off : off + 4])[0] >> 16
                        h = struct.unpack(">I", data[off + 4 : off + 8])[0] >> 16
                        if w > 0 and h > 0:
                            meta["width"] = w
                            meta["height"] = h
            elif btype == b"hdlr":
                data = f.read(16)
                if len(data) >= 12:
                    handler = data[8:12]
                    if handler == b"vide":
                        meta["videoTracks"] = meta.get("videoTracks", 0) + 1
                    elif handler == b"soun":
                        meta["audioTracks"] = meta.get("audioTracks", 0) + 1
                    elif handler in (b"sbtl", b"text"):
                        meta["subtitleTracks"] = meta.get("subtitleTracks", 0) + 1
            elif btype == b"stsd":
                data = f.read(48)
                if len(data) >= 16:
                    codec = data[12:16].decode("ascii", errors="ignore").strip()
                    if codec:
                        if codec in {"avc1", "avc3", "hvc1", "hev1", "mp4v", "vp09", "av01"}:
                            meta.setdefault("videoCodec", codec)
                        elif codec in {"mp4a", "ac-3", "ec-3", "alac", "Opus", "fLaC"}:
                            meta.setdefault("audioCodec", codec)
            elif btype in (b"\xa9nam", b"\xa9ART", b"\xa9alb", b"\xa9day", b"\xa9gen"):
                tag_name = {
                    b"\xa9nam": "title",
                    b"\xa9ART": "artist",
                    b"\xa9alb": "album",
                    b"\xa9day": "date",
                    b"\xa9gen": "genre",
                }[btype]
                atom_data = f.read(min(4096, box_end - payload_start))
                data_pos = atom_data.find(b"data")
                if data_pos >= 0 and data_pos + 12 <= len(atom_data):
                    val = _clean_text(atom_data[data_pos + 12 :].decode("utf-8", errors="replace"))
                    if val:
                        tags[tag_name] = val

            pos = pos + size

    with open(path, "rb") as f:
        walk_boxes(f, 0, file_size)
    if tags:
        meta["tags"] = tags
    return meta


def _parse_ogg(path: str) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    with open(path, "rb") as f:
        data = f.read(64 * 1024)
    if not data.startswith(b"OggS"):
        return meta
    vorbis_idx = data.find(b"\x01vorbis")
    if vorbis_idx >= 0 and vorbis_idx + 16 <= len(data):
        meta["audioCodec"] = "vorbis"
        meta["audioTracks"] = 1
        meta["channels"] = data[vorbis_idx + 11]
        meta["sampleRateHz"] = struct.unpack_from("<I", data, vorbis_idx + 12)[0]
    opus_idx = data.find(b"OpusHead")
    if opus_idx >= 0 and opus_idx + 16 <= len(data):
        meta["audioCodec"] = "opus"
        meta["audioTracks"] = 1
        meta["channels"] = data[opus_idx + 9]
        meta["sampleRateHz"] = 48000
    return meta


def _ffprobe_enrich(path: str, meta: dict[str, Any]) -> None:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe or os.environ.get("PIFV_DISABLE_FFPROBE") == "1":
        return
    try:
        proc = subprocess.run(
            [
                ffprobe,
                "-v",
                "quiet",
                "-print_format",
                "json",
                "-show_format",
                "-show_streams",
                path,
            ],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return
        payload = json.loads(proc.stdout)
    except Exception:
        return

    fmt = payload.get("format") if isinstance(payload, dict) else None
    streams = payload.get("streams") if isinstance(payload, dict) else None
    if isinstance(fmt, dict):
        with_dur = fmt.get("duration")
        if with_dur is not None and "durationSec" not in meta:
            with contextlib.suppress(TypeError, ValueError):
                meta["durationSec"] = round(float(with_dur), 2)
        with_br = fmt.get("bit_rate")
        if with_br is not None and "bitRate" not in meta:
            with contextlib.suppress(TypeError, ValueError):
                meta["bitRate"] = int(with_br)
        fmt_tags = fmt.get("tags")
        if isinstance(fmt_tags, dict) and fmt_tags:
            tags = dict(meta.get("tags") or {})
            for key, value in fmt_tags.items():
                if isinstance(value, str) and value.strip():
                    tags.setdefault(str(key).lower(), _clean_text(value)[:200])
            if tags:
                meta["tags"] = tags

    if isinstance(streams, list):
        v_count = 0
        a_count = 0
        s_count = 0
        for stream in streams:
            if not isinstance(stream, dict):
                continue
            stype = stream.get("codec_type")
            if stype == "video":
                v_count += 1
                meta.setdefault("videoCodec", stream.get("codec_name"))
                if stream.get("width") and "width" not in meta:
                    meta["width"] = int(stream["width"])
                if stream.get("height") and "height" not in meta:
                    meta["height"] = int(stream["height"])
            elif stype == "audio":
                a_count += 1
                meta.setdefault("audioCodec", stream.get("codec_name"))
                if stream.get("sample_rate") and "sampleRateHz" not in meta:
                    with contextlib.suppress(TypeError, ValueError):
                        meta["sampleRateHz"] = int(stream["sample_rate"])
                if stream.get("channels") and "channels" not in meta:
                    meta["channels"] = int(stream["channels"])
            elif stype == "subtitle":
                s_count += 1
        if v_count:
            meta["videoTracks"] = v_count
        if a_count:
            meta["audioTracks"] = a_count
        if s_count:
            meta["subtitleTracks"] = s_count


def _format_duration(seconds: float) -> str:
    whole = round(seconds)
    mins, secs = divmod(whole, 60)
    hours, mins = divmod(mins, 60)
    if hours:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins}:{secs:02d}"


def parse_media(
    path: str,
    extension: str,
    warnings: list[str],
    *,
    max_chars: int = 2000,
) -> tuple[dict[str, Any], str]:
    ext = extension.lower()
    is_audio = ext in AUDIO_EXTENSIONS
    kind = "audio" if is_audio else "video"
    file_size = os.path.getsize(path)
    media: dict[str, Any] = {"kind": kind}

    try:
        if ext == ".mp3":
            media.update(_parse_mp3(path, file_size))
        elif ext == ".flac":
            media.update(_parse_flac(path))
        elif ext in {".wav", ".avi"}:
            media.update(_parse_riff(path))
        elif ext in {".mp4", ".m4a", ".m4v", ".mov"}:
            media.update(_parse_mp4(path, file_size))
        elif ext in {".ogg", ".opus"}:
            media.update(_parse_ogg(path))
    except Exception as exc:
        warnings.append(f"media header parsing skipped: {exc}")

    # Fill missing container info (or MKV/WMV/FLV/WebM/VBR MP3) via ffprobe if installed.
    needs_ffprobe = "durationSec" not in media or (not is_audio and "width" not in media)
    if needs_ffprobe:
        _ffprobe_enrich(path, media)

    if not is_audio and not media.get("videoTracks") and media.get("audioTracks") and not media.get("width"):
        # Container like .mp4/.webm carrying audio only
        pass

    parts: list[str] = [f"Media: {kind}"]
    if "durationSec" in media:
        parts.append(f"Duration: {_format_duration(float(media['durationSec']))} ({media['durationSec']}s)")
    if media.get("width") and media.get("height"):
        parts.append(f"Resolution: {media['width']}x{media['height']}")
    codecs = [c for c in (media.get("videoCodec"), media.get("audioCodec")) if c]
    if codecs:
        parts.append(f"Codecs: {' / '.join(str(c) for c in codecs)}")
    if media.get("sampleRateHz") or media.get("channels"):
        parts.append(f"Audio stream: {media.get('channels', '?')}ch @ {media.get('sampleRateHz', '?')}Hz")
    if media.get("audioTracks") or media.get("subtitleTracks"):
        parts.append(
            f"Tracks: video={media.get('videoTracks', 0)} audio={media.get('audioTracks', 0)} subtitle={media.get('subtitleTracks', 0)}"
        )
    tags = media.get("tags")
    if isinstance(tags, dict) and tags:
        tag_lines = [f"{k}: {v}" for k, v in list(tags.items())[:10]]
        parts.extend(tag_lines)

    text_preview = "\n".join(parts)[:max_chars]
    metadata: dict[str, Any] = {
        "mediaKind": kind,
        "media": media,
        "mediaExtracted": bool(len(parts) > 1),
    }
    return metadata, text_preview


def probe_media(path: str, *, max_chars: int = 2_000) -> dict[str, Any]:
    ext = os.path.splitext(path)[1].lower()
    warnings: list[str] = []
    metadata, text_preview = parse_media(path, ext, warnings, max_chars=max_chars)
    return {
        "metadata": metadata,
        "text": text_preview,
        "warnings": warnings,
    }
