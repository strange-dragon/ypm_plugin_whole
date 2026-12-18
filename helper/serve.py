#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地音乐 HTTP 服务：127.0.0.1 绑定，token 鉴权，支持 Range，防目录穿越。

用法: serve.py <port> <token> --auto | <port> <token> <music_dir> ...
输出: 启动后 stdout 打印 "READY <port>"，之后保持运行。
路由: /track/<key>/<rootIndex>/<relpath>?token=...
"""
import os
import sys
import re
import mimetypes
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

from music_folders import host_music_folders
from artwork import find_artwork

ROOTS = []
TOKEN = ""
COVER_TOKEN = ""


def content_type_for(path):
    ext = os.path.splitext(path)[1].lower()
    return {
        ".mp3": "audio/mpeg", ".flac": "audio/flac", ".m4a": "audio/mp4",
        ".mp4": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg",
        ".oga": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
        ".ape": "audio/x-ape", ".wma": "audio/x-ms-wma", ".aiff": "audio/aiff",
        ".aif": "audio/aiff",
    }.get(ext, mimetypes.guess_type(path)[0] or "application/octet-stream")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # 静默访问日志，避免刷诊断面板。
        pass

    def _authorized(self):
        params = parse_qs(urlparse(self.path).query)
        token = params.get("token", [""])[0]
        expected = COVER_TOKEN if urlparse(self.path).path.startswith("/cover/") else TOKEN
        # Compare bytes; a malformed non-ASCII URL token should be a 403.
        return hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8"))

    def _resolve(self, raw_path):
        """把 /track/<key>/<rootIndex>/<relpath> 解析为对应目录内的绝对路径，越界返回 None。"""
        try:
            path = unquote(urlparse(raw_path).path).lstrip("/")
            m = re.match(r"^track/[^/]+/(\d+)/(.+)$", path)
            if not m:
                return None
            index = int(m.group(1))
            rel = m.group(2)
            if index < 0 or index >= len(ROOTS):
                return None
            root = os.path.realpath(ROOTS[index])
            full = os.path.realpath(os.path.join(root, rel))
            if os.path.commonpath((root, full)) != root:
                return None
            if not os.path.isfile(full):
                return None
            return full
        except Exception:
            return None

    def _cover(self, headers_only):
        path = unquote(urlparse(self.path).path).lstrip("/")
        match = re.fullmatch(r"cover/(\d+)/(.+)", path, flags=re.DOTALL)
        if not match:
            return self._deny(404)
        try:
            root = ROOTS[int(match[1])]
            track = os.path.join(root, match[2])
            image = find_artwork(track, root)
        except (IndexError, OSError, ValueError):
            image = None
        if not image:
            return self._deny(404)
        kind, data, _revision = image
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        if not headers_only:
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _deny(self, code=403):
        body = b"forbidden"
        self.send_response(code)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def do_HEAD(self):
        self._serve(headers_only=True)

    def do_GET(self):
        self._serve(headers_only=False)

    def _serve(self, headers_only=False):
        if not self._authorized():
            self._deny(403)
            return
        if urlparse(self.path).path.startswith("/cover/"):
            return self._cover(headers_only)
        full = self._resolve(self.path)
        if not full:
            self._deny(404)
            return

        try:
            size = os.path.getsize(full)
        except OSError:
            self._deny(404)
            return

        ctype = content_type_for(full)
        start, end = 0, size - 1
        range_header = self.headers.get("Range", "")
        partial = False
        match = re.match(r"bytes\s*=\s*(\d*)-(\d*)", range_header, re.I)
        if match:
            s, e = match.group(1), match.group(2)
            try:
                if s:
                    start = int(s)
                    if e:
                        end = min(int(e), size - 1)
                else:
                    # suffix range: bytes=-500
                    if e:
                        start = max(0, size - int(e))
                    end = size - 1
                if start >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return
                partial = True
            except Exception:
                start, end, partial = 0, size - 1, False

        length = end - start + 1
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Connection", "close")
        self.end_headers()

        if headers_only:
            return
        try:
            with open(full, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            pass


def main():
    global ROOTS, TOKEN, COVER_TOKEN
    if len(sys.argv) < 4:
        print("usage: serve.py <port> <token> --auto | <port> <token> <music_dir> ...", file=sys.stderr)
        sys.exit(1)
    port = int(sys.argv[1])
    TOKEN = sys.argv[2]
    COVER_TOKEN = hashlib.md5(("cover:" + TOKEN).encode("utf-8")).hexdigest()
    args = sys.argv[3:]
    if args and args[0] == "--auto":
        ROOTS = host_music_folders()
    else:
        for raw in args:
            full = os.path.abspath(os.path.expanduser(raw))
            # 与扫描结果保持原序号。一个目录被卸载不应导致其余曲目无法播放。
            ROOTS.append(full)
    if not ROOTS:
        print("没有可用的音乐目录", file=sys.stderr)
        sys.exit(1)

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    actual_port = server.server_address[1]
    print(f"READY {actual_port}", flush=True)
    try:
        server.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
