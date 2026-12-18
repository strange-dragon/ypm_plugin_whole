"""Bounded artwork lookup for a scanned local track; never fetch images."""
import os
import struct

MAX_BYTES = 8 * 1024 * 1024
_NAMES = ("cover", "folder", "front", "album", "albumart")
_EXTS = (".jpg", ".jpeg", ".png", ".webp")
AUDIO_EXTENSIONS = {
    ".mp3", ".flac", ".m4a", ".mp4", ".aac", ".ogg", ".oga",
    ".opus", ".wav", ".ape", ".wma", ".aiff", ".aif", ".m4b",
}


def _read_at(file, offset, count):
    file.seek(offset)
    return file.read(count)


def _mime(head):
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"RIFF") and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def _picture(file, start, length, probe):
    if length < 12 or length > MAX_BYTES:
        return None
    head = _read_at(file, start, 12)
    kind = _mime(head)
    if not kind:
        return None
    if probe:
        return kind, None
    raw = head + file.read(length - len(head))
    return (kind, raw) if len(raw) == length else None


def _syncsafe(raw):
    if len(raw) != 4 or any(b & 128 for b in raw):
        return 0
    return sum(b << (7 * (3 - i)) for i, b in enumerate(raw))


def _id3(file, size, probe):
    head = _read_at(file, 0, 10)
    if len(head) != 10 or head[:3] != b"ID3":
        return None
    ver, flags = head[3], head[5]
    if ver not in (2, 3, 4) or flags & 128 or (ver == 2 and flags & 64):
        return None
    end, pos = min(size, 10 + _syncsafe(head[6:10])), 10
    if flags & 64:
        ext = _read_at(file, pos, 4)
        pos += 4 + int.from_bytes(ext, "big") if ver == 3 else _syncsafe(ext)
    width = 6 if ver == 2 else 10
    any_picture = None
    for _ in range(1024):
        if pos + width > end:
            break
        h = _read_at(file, pos, width)
        if len(h) != width:
            break
        name = h[:3 if ver == 2 else 4]
        length = _syncsafe(h[4:8]) if ver == 4 else int.from_bytes(h[3:6] if ver == 2 else h[4:8], "big")
        begin, pos = pos + width, pos + width + length
        if not name.strip(b"\x00") or length <= 0 or pos > end:
            break
        if name not in (b"APIC", b"PIC") or (ver != 2 and h[9]):
            continue
        data = _read_at(file, begin, min(length, 2048))
        if len(data) < 6:
            continue
        info = 4 if ver == 2 else data.find(b"\x00", 1) + 1
        if info <= 0 or info + 1 >= len(data):
            continue
        typ = data[info]
        start = info + 1
        if data[0] in (1, 2):  # UTF-16 descriptor terminator is aligned to that field.
            while start + 1 < len(data) and data[start:start + 2] != b"\x00\x00":
                start += 2
            start += 2
        else:
            end_description = data.find(b"\x00", start)
            if end_description < 0:
                continue
            start = end_description + 1
        picture = _picture(file, begin + start, length - start, probe)
        if picture:
            if typ == 3:
                return picture
            any_picture = any_picture or picture
    return any_picture


def _flac(file, size, probe):
    if _read_at(file, 0, 4) != b"fLaC":
        return None
    pos, any_picture = 4, None
    for _ in range(512):
        h = _read_at(file, pos, 4)
        if len(h) != 4:
            break
        block = h[0] & 127
        length = int.from_bytes(h[1:4], "big")
        begin, pos = pos + 4, pos + 4 + length
        if pos > size:
            break
        if block == 6 and length >= 32:
            item = _read_at(file, begin, 8)
            typ, mime_length = struct.unpack(">II", item)
            desc_at = begin + 8 + mime_length
            if desc_at + 24 <= pos:
                description = _read_at(file, desc_at, 4)
                image_at = desc_at + 24 + int.from_bytes(description, "big")
                if image_at <= pos:
                    n = int.from_bytes(_read_at(file, image_at - 4, 4), "big")
                    if n <= pos - image_at:
                        picture = _picture(file, image_at, n, probe)
                        if picture:
                            if typ == 3:
                                return picture
                            any_picture = any_picture or picture
        if h[0] & 128:
            break
    return any_picture


def _m4a(file, size, probe):
    parents = {b"moov", b"udta", b"meta", b"ilst", b"covr"}
    budget = 8192

    def walk(pos, end, depth=0, cover=False):
        nonlocal budget
        if depth > 8:
            return None
        while pos + 8 <= end and budget:
            budget -= 1
            h = _read_at(file, pos, 8)
            if len(h) != 8:
                break
            length, typ = struct.unpack(">I4s", h)
            width = 8
            if length == 1:
                width = 16
                length = int.from_bytes(_read_at(file, pos + 8, 8), "big")
            elif length == 0:
                length = end - pos
            if length < width or pos + length > end:
                break
            start, stop = pos + width, pos + length
            if cover and typ == b"data" and stop - start >= 8:
                found = _picture(file, start + 8, stop - start - 8, probe)
                if found:
                    return found
            if typ in parents:
                found = walk(start + (4 if typ == b"meta" else 0), stop, depth + 1, typ == b"covr")
                if found:
                    return found
            pos = stop
        return None

    return walk(0, size)


def _contained(path, root):
    resolved = os.path.realpath(path)
    real_root = os.path.realpath(root)
    return resolved if os.path.commonpath((real_root, resolved)) == real_root else None


def find_artwork(path, root, probe=False, adjacent=None):
    """Embedded front art first, then common adjacent covers. Never follow outside root."""
    real = _contained(path, root)
    ext = os.path.splitext(path)[1].lower()
    if real is None or ext not in AUDIO_EXTENSIONS or not os.path.isfile(real):
        return None
    extractor = {".mp3": _id3, ".flac": _flac, ".m4a": _m4a, ".m4b": _m4a, ".mp4": _m4a}.get(ext)
    if extractor:
        try:
            with open(real, "rb") as audio:
                stat = os.fstat(audio.fileno())
                image = extractor(audio, stat.st_size, probe)
                if image:
                    return image[0], image[1], stat.st_mtime_ns
        except (OSError, ValueError, struct.error):
            pass
    try:
        folder = os.path.dirname(path)
        names = adjacent if adjacent is not None else {name.casefold(): name for name in os.listdir(folder)}
        for stem in _NAMES:
            for extension in _EXTS:
                name = names.get(stem + extension)
                if not name:
                    continue
                image_path = _contained(os.path.join(folder, name), root)
                if not image_path or not os.path.isfile(image_path):
                    continue
                with open(image_path, "rb") as art:
                    stat = os.fstat(art.fileno())
                    image = _picture(art, 0, stat.st_size, probe)
                    if image:
                        return image[0], image[1], stat.st_mtime_ns
    except (OSError, ValueError):
        pass
    return None
