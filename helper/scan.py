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

from music_folders import host_music_folders
from artwork import find_artwork, AUDIO_EXTENSIONS, _NAMES, _EXTS




def decode_bytes(raw, enc=0):
    """ID3 文本帧解码。enc: 0=ISO-8859-1 1=UTF-16(BOM) 2=UTF-16BE 3=UTF-8"""
    # UTF-16 的末尾零字节可能是最后一个码元的一部分，不可逐 byte 裁切。
    if enc not in (1, 2):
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
        if data[5] & 0x40:
            if ver == 3 and len(body) >= 4:
                pos = 4 + int.from_bytes(body[:4], "big")
            elif ver == 4:
                pos = syncsafe(body[:4])
        while pos + (6 if ver == 2 else 10) <= len(body):
            if ver == 2:
                fid = body[pos:pos + 3].decode("latin-1", errors="replace")
                fsize = (body[pos + 3] << 16) | (body[pos + 4] << 8) | body[pos + 5]
                header_len = 6
            else:
                fid = body[pos:pos + 4].decode("latin-1", errors="replace")
                size_bytes = body[pos + 4:pos + 8]
                fsize = syncsafe(size_bytes) if ver == 4 else int.from_bytes(size_bytes, "big")
                header_len = 10
            if not fid.strip("\x00") or fsize <= 0 or fsize > len(body) - pos - header_len:
                break
            content = body[pos + header_len:pos + header_len + fsize]
            pos += header_len + fsize
            if fid in ("TIT2", "TT2"):
                out["title"] = decode_bytes(content[1:], content[0] if content else 0)
            elif fid in ("TPE1", "TP1"):
                out["artist"] = decode_bytes(content[1:], content[0] if content else 0)
            elif fid in ("TPE2", "TP2"):
                out["album_artist"] = decode_bytes(content[1:], content[0] if content else 0)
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
                out["artist"] = tags.get("artist") or tags.get("albumartist") or tags.get("album artist", "")
                out["album_artist"] = tags.get("albumartist") or tags.get("album artist", "")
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
                out["album_artist"] = tags.get("albumartist") or tags.get("album artist", "")
                break
            if body.startswith(b"OpusHead"):
                out.setdefault("codec", "opus")
            if body.startswith(b"OpusTags"):
                tags = parse_vorbis_comment(body[8:])
                out.update({k: v for k, v in tags.items() if k in ("title", "artist", "album", "year")})
                out["album_artist"] = tags.get("albumartist") or tags.get("album artist", "")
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
        atom_walk(data, 0, len(data), {"mvhd", "©nam", "©ART", "©alb", "©day", "aART", "nam", "ART", "alb", "day"}, found)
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
                   "album": ("©alb", "alb"), "album_artist": ("aART", "aART"), "year": ("©day", "day")}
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


def read_m4a_metadata(file, end):
    """Read only the top-level moov atom, even when it follows a large mdat."""
    pos = 0
    while pos + 8 <= end:
        file.seek(pos)
        header = file.read(8)
        if len(header) != 8:
            break
        size, typ = struct.unpack(">I4s", header)
        if size == 1:
            extra = file.read(8)
            if len(extra) != 8:
                break
            size = int.from_bytes(extra, "big")
            header += extra
        elif size == 0:
            size = end - pos
        if size < len(header) or pos + size > end:
            break
        if typ == b"moov":
            # Limit tag parsing memory; never load the audio payload.
            if size > 16 * 1024 * 1024:
                break
            return parse_m4a(header + file.read(size - len(header)))
        pos += size
    return {}


def read_tags(path):
    """读取单个文件标签，返回 dict。"""
    info = {"title": "", "artist": "", "album": "", "year": "", "duration_ms": 0}
    try:
        with open(path, "rb") as f:
            ext = os.path.splitext(path)[1].lower()
            if ext in (".m4a", ".m4b", ".mp4"):
                info.update(read_m4a_metadata(f, os.fstat(f.fileno()).st_size))
            elif ext == ".mp3":
                head = f.read(1024 * 512)
                parsed = parse_id3v2(head)
                if not all(parsed.get(k) for k in ("title", "artist", "album", "year")) and f.seek(0, os.SEEK_END) >= 128:
                    f.seek(-128, os.SEEK_END)
                    info.update(parse_id3v1(f.read(128)))
                info.update({k: v for k, v in parsed.items() if v})
            elif ext == ".flac":
                info.update(parse_flac(f.read(1024 * 512)))
            elif ext in (".ogg", ".oga", ".opus"):
                info.update(parse_ogg(f.read(1024 * 512)))
    except Exception as e:
        print(f"# skip read {path}: {e}", file=sys.stderr)
        info["_tagReadError"] = True
    return info


def stat_signature(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def cover_signature(folder, names, real_root):
    result = []
    for stem in _NAMES:
        for extension in _EXTS:
            name = names.get(stem + extension)
            if name:
                try:
                    path = os.path.realpath(os.path.join(folder, name))
                    if os.path.commonpath((real_root, path)) == real_root:
                        result.append((name, path, stat_signature(os.stat(path))))
                except (OSError, ValueError):
                    result.append((name, None))
    return result


def scan_roots(roots, emit, lookup=None):
    count = 0
    seen_paths = set()
    pending = []

    def flush():
        if not pending:
            return
        hits = lookup([[key, signature] for key, signature, _ in pending]) if lookup else []
        for i, (key, signature, build) in enumerate(pending):
            if i in hits:
                emit({"reuse": key, "signature": signature})
            else:
                row = build()
                if lookup and not row.pop("_tagReadError", False):
                    row["signature"] = signature
                emit(row)
        pending.clear()
    for root_index, root in enumerate(roots):
        real_root = os.path.realpath(root)
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if not d.startswith(".")]
            images = {name.casefold(): name for name in filenames}
            covers = cover_signature(dirpath, images, real_root) if lookup else []
            for filename in sorted(filenames):
                if filename.startswith("."):
                    continue
                ext = os.path.splitext(filename)[1].lower()
                if ext not in AUDIO_EXTENSIONS:
                    continue
                full = os.path.join(dirpath, filename)
                try:
                    real = os.path.realpath(full)
                    # 播放服务不读取目录之外的文件；不要把无法播放的外部链接加入曲库。
                    if real in seen_paths or os.path.commonpath((real_root, real)) != real_root:
                        continue
                    stat = os.stat(full)
                except Exception:
                    continue
                seen_paths.add(real)
                rel = os.path.relpath(full, root)
                key = hashlib.md5(os.fsencode(full)).hexdigest()
                def build(full=full, root=root, root_index=root_index, rel=rel,
                          key=key, filename=filename, stat=stat, images=images):
                    tags = read_tags(full)
                    art = find_artwork(full, root, probe=True, adjacent=images)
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
                        "albumArtist": clean(tags.get("album_artist")),
                        "duration": duration,
                        "size": stat.st_size,
                        "year": clean(tags.get("year"))[:4],
                        **({"cover": str(art[2])} if art else {}),
                    }
                    if lookup and tags.get("_tagReadError"):
                        item["_tagReadError"] = True
                    return item
                if lookup:
                    # Path alone cannot identify an edited file or a newly selected root.
                    signature = hashlib.sha256(json.dumps(
                        [root, root_index, real, stat_signature(stat), covers]
                    ).encode("ascii")).hexdigest()
                    pending.append((key, signature, build))
                    if len(pending) == 32:
                        flush()
                else:
                    emit(build())
                count += 1
    flush()
    return count


def main():
    args = sys.argv[1:]
    framed = bool(args and args[0] == "--framed")
    if framed:
        args.pop(0)

    reuse = framed and bool(args and args[0] == "--reuse")
    if reuse:
        args.pop(0)

    def write(row):
        print(json.dumps(row, ensure_ascii=True), flush=True)

    if not args:
        sys.exit("usage: scan.py [--framed] --auto [--host-data-dir PATH] | <music_dir> ...")
    try:
        if args[0] == "--auto":
            data_dir = args[2] if len(args) == 3 and args[1] == "--host-data-dir" else None
            roots = host_music_folders(data_dir)
        else:
            roots = [os.path.abspath(os.path.expanduser(raw)) for raw in args]
            for root in roots:
                if not os.path.isdir(root):
                    raise ValueError("目录不存在: " + root)
    except (OSError, ValueError) as error:
        sys.exit(str(error))

    # v3.0.0 对 stdout 行有缓冲上限，并可能在子进程退出时先报告 EOF。
    # 按批等待消费确认，最后一批也等确认，避免大量曲目或扫完瞬间丢数据。
    batch = []

    def frame(row):
        write(row)
        control = sys.stdin.readline()
        if not row.get("__done__") and control.strip() != "next":
            sys.exit("本地音乐扫描已取消")

    def emit(row):
        if not framed:
            write(row)
            return
        batch.append(row)
        if len(batch) >= 64:
            frame({"tracks": batch})
            batch.clear()

    def lookup(batch):
        write({"cacheCheck": batch})
        response = sys.stdin.readline().strip()
        if len(response) != len(batch) or any(bit not in "01" for bit in response):
            sys.exit("本地音乐扫描缓存协议异常")
        return {index for index, bit in enumerate(response) if bit == "1"}

    count = scan_roots(roots, emit, lookup if reuse else None)
    if batch:
        frame({"tracks": batch})
    done = {"__done__": True, "count": count, "folders": roots}
    (frame if framed else write)(done)


if __name__ == "__main__":
    main()
