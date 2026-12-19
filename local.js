// 本地音乐桥接层：用 host.spawn 启动 helper 扫描目录 + 起本地 HTTP 服务。
// 插件沙箱本身读不到任意文件，所有本地文件访问都经这两个本机程序。
import { t } from "./i18n.js";
import { pickMatch } from "./core/match.js";

const SCAN = () => `${String(host.dir).replace(/\/+$/, "")}/helper/scan.py`;
const SERVE = () => `${String(host.dir).replace(/\/+$/, "")}/helper/serve.py`;

let tracks = null;        // 扫描结果（含 path 的原始数据）
// Process-local epoch plus each atomically committed library snapshot.
const detailEpoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let detailGeneration = 0;
let tracksAt = 0;         // 扫描时间戳
let server = null;        // { proc, port, token, base }
let serverTask = null;    // 启动中的 Promise，避免并发重复启动
let helperError = "";     // 最近一次 helper 错误（展示给用户）

let folders = [];
let scanTask = null;
let albumArt = new Map();
let scanCache = new Map();

const SCAN_TTL = 3 * 60 * 1000;
const SCAN_STALL = 24000;
const SCAN_LIMIT = 5 * 60 * 1000;

// 本地音乐直接复用播放器配置：scan.py --auto 读取播放器的 musicFolders（未设置时用 ~/Music、~/Documents/Music）。
export function enabled() {
  return true;
}

export function musicDirs() {
  return [...folders];
}

function fail(code, message) {
  throw Object.assign(new Error(t(message)), { code });
}

function stopServer() {
  const old = server;
  server = null;
  try { old?.proc.kill(); } catch (_) {}
}

// 扫描播放器配置的音乐目录。未完成或失败不缓存空列表，也保留上次成功的曲库。
export async function scan({ force = false } = {}) {
  if (scanTask) return scanTask;
  if (!force && tracks && Date.now() - tracksAt < SCAN_TTL) return tracks;
  scanTask = scanNow(force).finally(() => { scanTask = null; });
  return scanTask;
}

async function scanNow(force) {
  const args = [SCAN(), "--framed", "--reuse", "--auto"];
  const prior = force ? new Map() : scanCache;
  if (host.dataDir) args.push("--host-data-dir", String(host.dataDir));
  let proc;
  let timer;
  let deadline;
  let closed = false;
  try {
    proc = host.spawn("python3", args);
    let armStall;
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("扫描超过总时限")), SCAN_LIMIT);
      const stalled = () => reject(new Error("扫描长时间没有进展"));
      armStall = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(stalled, SCAN_STALL);
      };
      armStall();
    });
    const scanOutput = async () => {
      const out = [];
      const nextCache = new Map();
      for (;;) {
        const line = await proc.readLine();
        if (closed || line == null) throw new Error("扫描程序提前退出");
        const row = JSON.parse(line);
        if (row.__done__) {
          if (row.count !== out.length || !Array.isArray(row.folders)) {
            throw new Error("本地曲库扫描结果不完整");
          }
          proc.closeStdin(); // 结果已完整送达，结束 helper。
          return { out, roots: row.folders, nextCache };
        }
        if (Array.isArray(row.cacheCheck)) {
          proc.write(row.cacheCheck.map(([key, signature]) =>
            prior.get(key)?.signature === signature ? "1" : "0").join("") + "\n");
          continue;
        }
        if (!Array.isArray(row.tracks)) throw new Error("本地曲库扫描协议异常");
        const before = out.length;
        for (const track of row.tracks) {
          const entry = track?.reuse ? prior.get(track.reuse) : track;
          if (track?.reuse && entry?.signature !== track.signature) {
            throw new Error("本地曲库缓存版本不一致");
          }
          if (entry?.key && entry.path) {
            if (entry.signature && nextCache.size < 10000
              && (track.reuse || JSON.stringify(entry).length <= 4096)) nextCache.set(entry.key, entry);
            const { signature, ...item } = entry;
            out.push(item);
          }
        }
        if (out.length > before) armStall();
        proc.write("next\n");
      }
    };
    const { out, roots, nextCache } = await Promise.race([
      scanOutput(),
      timeout,
    ]);
    if (JSON.stringify(folders) !== JSON.stringify(roots)) stopServer();
    folders = roots;
    inferAlbumArtists(out);
    tracks = out;
    scanCache = nextCache;
    albumArt = new Map();
    for (const row of out) {
      const id = albumId(row);
      if (id && row.cover && !albumArt.has(id)) albumArt.set(id, row);
    }
    detailGeneration++;
    tracksAt = Date.now();
    helperError = roots.length ? "" : "没有可用的音乐文件夹，请在播放器设置中添加本地音乐目录。";
    console.info(`[unlock] local scan: ${out.length} tracks from ${roots.length} folders`);
    return tracks;
  } catch (error) {
    let detail = "";
    try { detail = String(proc?.errorOutput() || "").trim().split("\n").slice(-1)[0]; } catch (_) {}
    const reason = detail || error?.message || String(error);
    helperError = proc
      ? `本地曲库扫描失败：${reason}`
      : `无法启动 Python 3：${reason}。请确认已安装 Python 3，并在插件菜单中允许运行本机程序。`;
    console.warn(`[unlock] ${helperError}`);
    try { proc?.kill(); } catch (_) {}
    return tracks || [];
  } finally {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    if (deadline !== undefined) clearTimeout(deadline);
  }
}

export function detailSnapshot() {
  return { rows: tracks || [], detailRevision: detailGeneration
    ? `desktop-${detailEpoch}-${detailGeneration}` : "" };
}

export function cachedTracks() {
  return enabled() ? (tracks || []) : [];
}

// 启动（或复用）本地 HTTP 服务。返回 { base, token, port } 或 null。
export async function ensureServer() {
  if (server?.proc) return server;
  if (serverTask) return serverTask;
  serverTask = (async () => {
    // token 固定存本地，避免每次启动换 token 导致缓存的 URL 失效。
    let token = host.storage.get("localToken");
    if (!token) {
      token = host.crypto.md5(`${Date.now()}:${Math.random()}`);
      host.storage.set("localToken", token);
    }
    const roots = folders;
    let proc;
    try {
      proc = host.spawn("python3", [SERVE(), "0", token, ...roots]);
    } catch (error) {
      helperError = "未允许运行本机程序，无法播放本地文件。请在插件菜单里允许运行本机程序。";
      console.warn(`[unlock] local serve spawn failed: ${error?.message || error}`);
      return null;
    }
    // 只读第一行 READY，之后服务保持运行。
    let port = 0;
    let timer;
    try {
      const line = await Promise.race([
        proc.readLine(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("serve timeout")), 5000);
        }),
      ]);
      const m = /READY\s+(\d+)/.exec(String(line || ""));
      if (m) port = Number(m[1]);
    } catch (error) {
      console.warn(`[unlock] local serve ready failed: ${error?.message || error}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (roots !== folders && JSON.stringify(roots) !== JSON.stringify(folders)) {
      try { proc.kill(); } catch (_) {}
      return null;
    }
    if (!port) {
      try { proc.kill(); } catch (_) {}
      helperError = "本地播放服务启动失败，请检查音乐目录及插件日志。";
      return null;
    }
    helperError = "";
    server = {
      proc,
      port,
      token,
      base: `http://127.0.0.1:${port}`,
    };
    const active = server;
    const clear = () => { if (server === active) server = null; };
    proc.wait().then(clear, clear);
    console.info(`[unlock] local server ready on ${port}`);
    return active;
  })().finally(() => { serverTask = null; });
  return serverTask;
}

// 只有曲库实际有封面才需要在浏览时启动现有的本机服务。
export async function scanForDisplay() {
  const list = await scan();
  if (list.some((row) => row.cover)) await ensureServer();
  return list;
}

const ALBUM_PREFIX = "local-album:";
const ALBUM_V2 = ALBUM_PREFIX + "v2:";
const foldAlbumText = (value) => String(value || "").trim().toLowerCase();

function inferAlbumArtists(rows) {
  const folders = new Map();
  for (const row of rows) {
    row.albumArtist = String(row.albumArtist || "").trim();
    if (!foldAlbumText(row.album)) continue;
    const parts = String(row.path || "").split(host.platform === "windows" ? /[\\/]/ : "/");
    parts.pop();
    if (/^(?:cd|disc|disk)[ _.-]*[0-9]+$/i.test(parts.at(-1) || "")) parts.pop();
    const key = JSON.stringify([parts, foldAlbumText(row.album)]);
    if (!folders.has(key)) folders.set(key, []);
    folders.get(key).push(row);
  }
  for (const tracks of folders.values()) {
    const tagged = new Map();
    const votes = new Map();
    for (const row of tracks) {
      if (row.albumArtist) tagged.set(foldAlbumText(row.albumArtist), row.albumArtist);
      else if (row.artists?.[0]) {
        const artist = row.artists[0];
        votes.set(artist, (votes.get(artist) || 0) + 1);
      }
    }
    let best = "";
    let total = 0;
    for (const [artist, votesForArtist] of votes) {
      if (votesForArtist > total) { best = artist; total = votesForArtist; }
    }
    const inferred = tagged.size === 1 ? tagged.values().next().value : best;
    for (const row of tracks) {
      if (!row.albumArtist) row.albumArtist = inferred;
    }
  }
}

export function albumId(row) {
  if (!foldAlbumText(row.album)) return "";
  return ALBUM_V2 + encodeURIComponent(JSON.stringify([
    foldAlbumText(row.albumArtist),
    foldAlbumText(row.album),
  ]));
}

export function rowsForAlbum(rows, requestedId) {
  if (requestedId.startsWith(ALBUM_V2)) {
    return rows.filter((row) => albumId(row) === requestedId);
  }
  const name = requestedId.slice(ALBUM_PREFIX.length);
  const matches = rows.filter((row) => row.album && foldAlbumText(row.album) === foldAlbumText(name));
  const ids = new Set(matches.map(albumId));
  return ids.size === 1 ? matches : [];
}

export function coverUrl(row, albumOnly = false) {
  const selected = !albumOnly && row.cover ? row : albumArt.get(albumId(row));
  if (!server || !selected?.cover || !selected.rel) return "";
  const segments = String(selected.rel).split(host.platform === "windows" ? /[\/\\]/ : "/");
  const path = segments.map((segment) => encodeURIComponent(segment)).join("/");
  const token = host.crypto.md5(`cover:${server.token}`);
  return `${server.base}/cover/${Number(selected.root) || 0}/${path}?token=${encodeURIComponent(token)}&v=${encodeURIComponent(selected.cover)}`;
}

// 本地 key -> 宿主 Track（id 加 local: 前缀，与网络歌区分）。
export function toTrack(row) {
  const artists = (row.artists || []).map((name) => ({ id: `local-artist:${name}`, name: String(name) }));
  const album = albumName(row);
  const imageUrl = coverUrl(row);
  return {
    id: `local:${row.key}`,
    name: String(row.name || "未命名"),
    artists,
    album: {
      id: albumId(row),
      name: album,
      ...(imageUrl ? { imageUrl } : {}),
    },
    duration: Number(row.duration) || 0,
  };
}

export function albumName(row) {
  return String(row.album || "未知专辑");
}

export function isLocalId(id) {
  return String(id || "").startsWith("local:");
}

// 在本地曲库里严格匹配同款，避免把伴奏/翻唱当原曲。
export function pickLocalMatch(list, name, wantArtist, wantMs) {
  return pickMatch(
    list,
    (row) => row?.name,
    (row) => (row?.artists || []).join(" "),
    (row) => row?.duration,
    name,
    wantArtist,
    wantMs,
  );
}

export function keyOfLocalId(id) {
  return String(id || "").slice(6);
}

// 本地曲目 -> AudioStream（走本地 HTTP 服务，带 token，支持 Range）。
export async function streamOf(id, requestedQuality = "high") {
  const key = keyOfLocalId(id);
  const list = await scan();
  const row = list.find((item) => item.key === key);
  if (!row) fail("unavailable", helperError || "未找到本地文件，请重新扫描曲库");
  const srv = await ensureServer();
  if (!srv) fail("unavailable", helperError || "本地播放服务不可用");

  // URL 只带目录序号和相对路径，不暴露绝对路径：/track/<key>/<rootIndex>/<relpath>
  const rootIndex = Number(row.root) || 0;
  const rel = String(row.rel || String(row.path).split(/[\/\\]/).pop() || "");
  const encoded = rel.split(/[\/\\]/).map((seg) => encodeURIComponent(seg)).join("/");
  const url = `${srv.base}/track/${encodeURIComponent(key)}/${rootIndex}/${encoded}?token=${encodeURIComponent(srv.token)}`;

  const ext = String(row.path).split(".").pop().toLowerCase();
  const type = ({ mp3: "mp3", flac: "flac", m4a: "m4a", ogg: "ogg", opus: "ogg",
    wav: "wav", ape: "ape", aac: "aac" })[ext] || "mp3";
  return {
    url,
    type,
    quality: type === "flac" ? "lossless" : requestedQuality,
    ...(Number(row.size) ? { size: Number(row.size) } : {}),
  };
}

export function status() {
  return {
    enabled: enabled(),
    dirs: musicDirs(),
    count: cachedTracks().length,
    scannedAt: tracksAt,
    serverPort: server?.port || 0,
    error: helperError,

  };
}
