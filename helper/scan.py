#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""扫描本地音乐目录，解析标签，逐行输出 JSON。

只依赖 Python 标准库，避免用户额外安装 mutagen。
支持 MP3(ID3v1/v2)、FLAC(Vorbis Comment)、M4A(Apple Atom)、OGG/Opus。
每行一条：{"key","path","name","artists","album","duration","size","year"}
"""
import os
import sys
import json
import struct
import hashlib

AUDIO_EXT = {
    ".mp3", ".flac", ".m4a", ".mp4", ".aac", ".ogg", ".oga",
    ".opus", ".wav", ".ape", ".wma", ".aiff", ".aif", ".m4b",
}


def decode_bytes(raw, enc=0):
    """ID3 文本帧解码。enc: 0=ISO-8859-1 1=UTF-16(BOM) 2=UTF-16BE 3=UTF-8"""
    raw = raw.rstrip(b"\x00")
    try:
        if enc == 0:
            return raw.decode("latin-1")
        if enc == 1:
            return raw.decode("utf-16", errors="replace")
        if enc == 2:
            return raw.decode("utf-16-be", errors="replace")
        return raw.decode("utf-8", errors="replace")
    except Exception:
        return raw.decode("latin-1", errors="replace")


def syncsafe(data):
    if len(data) < 4:
        return 0
    return ((data[0] & 0x7F) << 21) | ((data[1] & 0x7F) << 14) | ((data[2] & 0x7F) << 7) | (data[3] & 0x7F)


def parse_id3v2(data):
    """返回 {title, artist, album, year, duration_ms}"""
    out = {}
    try:
        if len(data) < 10 or data[:3] != b"ID3":
            return out
        ver = data[3]
        tag_size = syncsafe(data[6:10])
        body = data[10:10 + tag_size]
        pos = 0
        while pos + 10 <= len(body):
            if ver == 2:
                fid = body[pos:pos + 3].decode("latin-1", errors="replace")
                fsize = (body[pos + 3] << 16) | (body[pos + 4] << 8) | body[pos + 5]
                header_len = 6
            else:
                fid = body[pos:pos + 4].decode("latin-1", errors="replace")
                fsize = struct.unpack(">I", body[pos + 4:pos + 8])[0]
                header_len = 10
            if not fid.strip("\x00") or fsize <= 0 or fsize > len(body) - pos:
                break
            content = body[pos + header_len:pos + header_len + fsize]
            pos += header_len + fsize
            if fid in ("TIT2", "TT2"):
                out["title"] = decode_bytes(content[1:], content[0] if content else 0)
            elif fid in ("TPE1", "TP1"):
                out["artist"] = decode_bytes(content[1:], content[0] if content else 0)
            elif fid in ("TALB", "TAL"):
                out["album"] = decode_bytes(content[1:], content[0] if content else 0)
            elif fid in ("TYER", "TDRC", "TYE"):
                out["year"] = decode_bytes(content[1:], content[0] if content else 0)[:4]
            elif fid in ("TLEN", "TLE"):
                try:
                    out["duration_ms"] = int(float(decode_bytes(content[1:], 0)))
                except Exception:
                    pass
    except Exception:
        pass
    return out


def decode_id3v1_text(raw):
    """ID3v1 规范是 Latin-1，但中文文件普遍写 GBK；按字节特征自动探测。"""
    raw = raw.rstrip(b"\x00 ")
    if not raw:
        return ""
    if any(b >= 0x80 for b in raw):
        try:
            text = raw.decode("gbk")
            # 解出 CJK 说明确实是 GBK/GB18030，而不是拉丁语重音字符。
            if any("\u4e00" <= c <= "\u9fff" for c in text):
                return text
        except Exception:
            pass
    return raw.decode("latin-1", errors="replace")


def parse_id3v1(tail):
    """MP3 末尾 128 字节 ID3v1。"""
    out = {}
    try:
        if len(tail) < 128 or tail[:3] != b"TAG":
            return out
        out["title"] = decode_id3v1_text(tail[3:33])
        out["artist"] = decode_id3v1_text(tail[33:63])
        out["album"] = decode_id3v1_text(tail[63:93])
        out["year"] = tail[93:97].rstrip(b"\x00 ").decode("latin-1", errors="replace")[:4]
    except Exception:
        pass
    return out


def parse_vorbis_comment(blob):
    """Vorbis/Opus Comment 块，返回小写键 -> 值。"""
    result = {}
    try:
        pos = 0
        if len(blob) < 4:
            return result
        vendor_len = struct.unpack("<I", blob[pos:pos + 4])[0]
        pos += 4 + vendor_len
        if pos + 4 > len(blob):
            return result
        count = struct.unpack("<I", blob[pos:pos + 4])[0]
        pos += 4
        for _ in range(count):
            if pos + 4 > len(blob):
                break
            length = struct.unpack("<I", blob[pos:pos + 4])[0]
            pos += 4
            item = blob[pos:pos + length].decode("utf-8", errors="replace")
            pos += length
            if "=" in item:
                key, value = item.split("=", 1)
                result.setdefault(key.strip().lower(), value.strip())
    except Exception:
        pass
    return result


def parse_flac(data):
    """FLAC：STREAMINFO 取时长，VORBIS_COMMENT 取标签。"""
    out = {}
    try:
        if len(data) < 8 or data[:4] != b"fLaC":
            return out
        pos = 4
        while pos + 4 <= len(data):
            header = data[pos]
            is_last = header & 0x80
            block_type = header & 0x7F
            length = int.from_bytes(data[pos + 1:pos + 4], "big")
            block = data[pos + 4:pos + 4 + length]
            pos += 4 + length
            if block_type == 0 and len(block) >= 18:
                packed = int.from_bytes(block[10:18], "big")
                sample_rate = (packed >> 44) & 0xFFFFF
                total_samples = packed & 0xFFFFFFFFF
                if sample_rate and total_samples:
                    out["duration_ms"] = int(total_samples * 1000 / sample_rate)
            elif block_type == 4:
                tags = parse_vorbis_comment(block)
                out["title"] = tags.get("title", "")
                out["artist"] = tags.get("artist") or tags.get("album artist", "")
                out["album"] = tags.get("album", "")
                out["year"] = tags.get("date", "")[:4]
            if is_last:
                break
    except Exception:
        pass
    return out


def parse_ogg(data):
    """OGG/Opus：在前几页里找 Vorbis/Opus 注释头。"""
    out = {}
    try:
        if data[:4] != b"OggS":
            return out
        pos = 0
        for _ in range(4):
            if pos + 27 > len(data) or data[pos:pos + 4] != b"OggS":
                break
            nseg = data[pos + 26]
            seg_table = data[pos + 27:pos + 27 + nseg]
            body_len = sum(seg_table)
            body_start = pos + 27 + nseg
            body = data[body_start:body_start + body_len]
            if body.startswith(b"\x01vorbis"):
                tags = parse_vorbis_comment(body[7:])
                out.update({k: v for k, v in tags.items() if k in ("title", "artist", "album", "year")})
                break
            if body.startswith(b"OpusHead"):
                out.setdefault("codec", "opus")
            if body.startswith(b"OpusTags"):
                tags = parse_vorbis_comment(body[8:])
                out.update({k: v for k, v in tags.items() if k in ("title", "artist", "album", "year")})
                break
            pos = body_start + body_len
    except Exception:
        pass
    return out


def atom_walk(data, start, end, targets, found, depth=0):
    """递归遍历 ISO BMFF atom，收集目标路径上的内容。"""
    if depth > 6:
        return
    pos = start
    while pos + 8 <= end:
        size = struct.unpack(">I", data[pos:pos + 4])[0]
        typ = data[pos + 4:pos + 8].decode("latin-1", errors="replace")
        header = 8
        if size == 1 and pos + 16 <= end:
            size = struct.unpack(">Q", data[pos + 8:pos + 16])[0]
            header = 16
        if size == 0:
            size = end - pos
        if size < header or pos + size > end:
            break
        payload_start = pos + header
        payload_end = pos + size
        if typ in targets:
            found.setdefault(typ, data[payload_start:payload_end])
        if typ in ("moov", "udta", "meta", "ilst", "trak", "mdia"):
            extra = 4 if typ == "meta" else 0
            atom_walk(data, payload_start + extra, payload_end, targets, found, depth + 1)
        pos += size


def parse_m4a(data):
    """M4A/M4B：moov.mvhd 取时长，ilst 取标签。"""
    out = {}
    try:
        found = {}
        atom_walk(data, 0, len(data), {"mvhd", "©nam", "©ART", "©alb", "©day", "nam", "ART", "alb", "day"}, found)
        mvhd = found.get("mvhd")
        if mvhd and len(mvhd) >= 20:
            version = mvhd[0]
            if version == 0 and len(mvhd) >= 20:
                timescale = struct.unpack(">I", mvhd[12:16])[0]
                duration = struct.unpack(">I", mvhd[16:20])[0]
            else:
                timescale = struct.unpack(">I", mvhd[20:24])[0]
                duration = struct.unpack(">Q", mvhd[24:32])[0]
            if timescale and duration:
                out["duration_ms"] = int(duration * 1000 / timescale)
        mapping = {"title": ("©nam", "nam"), "artist": ("©ART", "ART"),
                   "album": ("©alb", "alb"), "year": ("©day", "day")}
        for key, names in mapping.items():
            atom = found.get(names[0]) or found.get(names[1])
            if not atom:
                continue
            # ilst 子 atom 内是 data atom：size(4) + "data"(4) + flags(4) + locale(4) + value
            idx = atom.find(b"data")
            value = atom[idx + 12:] if idx >= 0 else atom
            out[key] = decode_bytes(value, 3).strip()
    except Exception:
        pass
    return out


def clean(value):
    if not value:
        return ""
    return " ".join(str(value).replace("\x00", "").split()).strip()


def split_artists(value):
    if not value:
        return []
    parts = []
    for chunk in value.replace("；", ";").replace("、", ",").replace("/", ";").split(";"):
        for sub in chunk.split(","):
            name = clean(sub)
            # 去掉 feat. 这类合作后缀，保留主歌手。
            import re
            name = re.sub(r"\s*\(?(feat\.?|ft\.?|featuring)\s+.*$", "", name, flags=re.I).strip()
            if name and name.lower() not in [p.lower() for p in parts]:
                parts.append(name)
    return parts[:6]


def name_from_filename(path):
    base = os.path.splitext(os.path.basename(path))[0]
    import re
    base = re.sub(r"^\d{1,3}[\s._-]+", "", base)
    base = re.sub(r"\s*-\s*", " - ", base)
    if " - " in base:
        head, tail = base.split(" - ", 1)
        head, tail = clean(head), clean(tail)
        if head and tail:
            # 中文曲库「歌名 - 歌手」更常见；英文则相反。按是否含 CJK 决定方向。
            cjk = re.compile(r"[\u4e00-\u9fff]")
            if cjk.search(head) or cjk.search(tail):
                return head, split_artists(tail)
            return tail, split_artists(head)
    return clean(base), []


def read_tags(path):
    """读取单个文件标签，返回 dict。"""
    info = {"title": "", "artist": "", "album": "", "year": "", "duration_ms": 0}
    try:
        with open(path, "rb") as f:
            head = f.read(1024 * 512)
            f.seek(0, os.SEEK_END)
            size = f.tell()
            tail = b""
            if size > 128:
                f.seek(size - 128)
                tail = f.read(128)
            ext = os.path.splitext(path)[1].lower()
            if ext == ".mp3":
                info.update(parse_id3v2(head))
                if not info["title"]:
                    info.update(parse_id3v1(tail))
            elif ext == ".flac":
                info.update(parse_flac(head))
            elif ext in (".m4a", ".m4b", ".mp4", ".aac"):
                info.update(parse_m4a(head))
            elif ext in (".ogg", ".oga", ".opus"):
                info.update(parse_ogg(head))
    except Exception as e:
        print(f"# skip read {path}: {e}", file=sys.stderr)
    return info


def app_support_dirs():
    """YesPlayMusic 的应用数据目录（发布版在前，dev 版兜底）。"""
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        base = os.path.join(home, "Library", "Application Support")
        names = ("YesPlayMusic", "YesPlayMusic-dev")
    elif sys.platform == "win32":
        base = os.environ.get("APPDATA") or home
        names = ("YesPlayMusic", "YesPlayMusic-dev")
    else:
        base = os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share")
        names = ("YesPlayMusic", "YesPlayMusic-dev")
    return [os.path.join(base, n) for n in names]


def host_music_folders():
    """直接复用播放器的本地音乐文件夹配置（prefs.json 的 musicFolders）。"""
    folders = None
    for support in app_support_dirs():
        prefs = os.path.join(support, "prefs.json")
        if not os.path.isfile(prefs):
            continue
        try:
            with open(prefs, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except Exception:
            continue
        value = data.get("musicFolders")
        if isinstance(value, list):
            folders = [str(x) for x in value if isinstance(x, str) and str(x).strip()]
            break
    if folders is None:
        # 播放器从未改过设置时，它自己的默认目录就是这两个里存在的。
        folders = [os.path.join(os.path.expanduser("~"), "Music"),
                   os.path.join(os.path.expanduser("~"), "Documents", "Music")]
    out, seen = [], set()
    for folder in folders:
        full = os.path.abspath(os.path.expanduser(folder))
        if full in seen or not os.path.isdir(full):
            continue
        seen.add(full)
        out.append(full)
    return out


def scan_roots(roots):
    count = 0
    seen_paths = set()
    for root_index, root in enumerate(roots):
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if not d.startswith(".")]
            for filename in sorted(filenames):
                if filename.startswith("."):
                    continue
                ext = os.path.splitext(filename)[1].lower()
                if ext not in AUDIO_EXT:
                    continue
                full = os.path.join(dirpath, filename)
                try:
                    real = os.path.realpath(full)
                    if real in seen_paths:
                        continue
                    stat = os.stat(full)
                except Exception:
                    continue
                seen_paths.add(real)
                rel = os.path.relpath(full, root)
                key = hashlib.md5(full.encode("utf-8")).hexdigest()
                tags = read_tags(full)
                fname_title, fname_artists = name_from_filename(filename)
                title = clean(tags.get("title")) or fname_title
                artists = split_artists(tags.get("artist")) or fname_artists
                album = clean(tags.get("album"))
                duration = int(tags.get("duration_ms") or 0)
                item = {
                    "key": key,
                    "path": full,
                    "root": root_index,
                    "rel": rel,
                    "name": title,
                    "artists": artists,
                    "album": album,
                    "duration": duration,
                    "size": stat.st_size,
                    "year": clean(tags.get("year"))[:4],
                }
                print(json.dumps(item, ensure_ascii=False), flush=True)
                count += 1
    return count


def main():
    if len(sys.argv) < 2:
        print("usage: scan.py --auto | <music_dir> ...", file=sys.stderr)
        sys.exit(1)
    if sys.argv[1] == "--auto":
        roots = host_music_folders()
    else:
        roots = []
        for raw in sys.argv[1:]:
            root = os.path.abspath(os.path.expanduser(raw))
            if not os.path.isdir(root):
                print(json.dumps({"error": "目录不存在: " + root}, ensure_ascii=False))
                sys.exit(1)
            roots.append(root)
    count = scan_roots(roots)
    print(json.dumps({"__done__": True, "count": count, "folders": roots}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
