// 本地音乐桥接层：用 host.spawn 启动 helper 扫描目录 + 起本地 HTTP 服务。
// 插件沙箱本身读不到任意文件，所有本地文件访问都经这两个本机程序。
import { t } from "./i18n.js";
import { pickMatch } from "./core/match.js";

const SCAN = () => `${String(host.dir).replace(/\/+$/, "")}/helper/scan.py`;
const SERVE = () => `${String(host.dir).replace(/\/+$/, "")}/helper/serve.py`;

let tracks = null;        // 扫描结果（含 path 的原始数据）
let tracksAt = 0;         // 扫描时间戳
let server = null;        // { proc, port, token, base }
let serverTask = null;    // 启动中的 Promise，避免并发重复启动
let helperError = "";     // 最近一次 helper 错误（展示给用户）

const SCAN_TTL = 3 * 60 * 1000;

function setting(key, fallback = "") {
  const value = host.setting(key);
  return value === "" || value == null ? fallback : String(value);
}

export function enabled() {
  return setting("localEnabled") === "true";
}

export function musicDir() {
  return setting("localDir").trim();
}

function fail(code, message) {
  throw Object.assign(new Error(t(message)), { code });
}

// 判断本机程序权限是否被允许：先试一次轻量调用，未授权时 host.spawn 会抛错。
function canSpawn() {
  try {
    const p = host.spawn("python3", ["-c", "pass"]);
    p.wait().catch(() => {});
    return true;
  } catch (_) {
    return false;
  }
}

// 逐行读进程 stdout 直到结束，返回行数组。
async function readAllLines(proc, timeoutMs = 25000) {
  const lines = [];
  const timer = setTimeout(() => {
    try { proc.kill(); } catch (_) {}
  }, timeoutMs);
  try {
    for (;;) {
      const line = await proc.readLine();
      if (line == null) break;
      lines.push(line);
    }
    return lines;
  } finally {
    clearTimeout(timer);
  }
}

// 扫描目录，返回 [{key,path,name,artists,album,duration,size,year}]
export async function scan({ force = false } = {}) {
  if (!enabled()) return [];
  const dir = musicDir();
  if (!dir) return [];
  if (!force && tracks && Date.now() - tracksAt < SCAN_TTL) return tracks;

  let proc;
  try {
    proc = host.spawn("python3", [SCAN(), dir]);
  } catch (error) {
    helperError = "未允许运行本机程序，无法读取本地音乐。请在插件菜单里允许运行本机程序。";
    console.warn(`[unlock] local scan spawn failed: ${error?.message || error}`);
    return tracks || [];
  }

  const lines = await readAllLines(proc, 40000);
  const out = [];
  let root = dir;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch (_) { continue; }
    if (row.__done__) {
      root = row.root || root;
      continue;
    }
    if (row.error) {
      helperError = row.error;
      continue;
    }
    if (row.key && row.path) out.push(row);
  }
  helperError = "";
  tracks = out;
  tracksAt = Date.now();
  try { host.storage.set("localDirRoot", root); } catch (_) {}
  console.info(`[unlock] local scan: ${out.length} tracks from ${dir}`);
  return out;
}

export function cachedTracks() {
  return enabled() ? (tracks || []) : [];
}

// 启动（或复用）本地 HTTP 服务。返回 { base, token, port } 或 null。
export async function ensureServer() {
  if (server?.proc) return server;
  if (serverTask) return serverTask;
  serverTask = (async () => {
    const dir = musicDir();
    if (!dir) return null;
    // token 固定存本地，避免每次启动换 token 导致缓存的 URL 失效。
    let token = host.storage.get("localToken");
    if (!token) {
      token = host.crypto.md5(`${Date.now()}:${Math.random()}`);
      host.storage.set("localToken", token);
    }
    let proc;
    try {
      proc = host.spawn("python3", [SERVE(), dir, "0", token]);
    } catch (error) {
      helperError = "未允许运行本机程序，无法播放本地文件。请在插件菜单里允许运行本机程序。";
      console.warn(`[unlock] local serve spawn failed: ${error?.message || error}`);
      return null;
    }
    // 只读第一行 READY，之后服务保持运行。
    let port = 0;
    try {
      const line = await Promise.race([
        proc.readLine(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("serve timeout")), 8000)),
      ]);
      const m = /READY\s+(\d+)/.exec(String(line || ""));
      if (m) port = Number(m[1]);
    } catch (error) {
      console.warn(`[unlock] local serve ready failed: ${error?.message || error}`);
    }
    if (!port) {
      try { proc.kill(); } catch (_) {}
      helperError = "本地播放服务启动失败，请检查端口占用。";
      return null;
    }
    helperError = "";
    server = {
      proc,
      port,
      token,
      base: `http://127.0.0.1:${port}`,
    };
    console.info(`[unlock] local server ready on ${port}`);
    return server;
  })().finally(() => { serverTask = null; });
  return serverTask;
}

// 本地 key -> 宿主 Track（id 加 local: 前缀，与网络歌区分）。
export function toTrack(row) {
  const artists = (row.artists || []).map((name) => ({ id: "", name: String(name) }));
  return {
    id: `local:${row.key}`,
    name: String(row.name || "未命名"),
    artists,
    album: {
      id: `local-album:${row.album || ""}`,
      name: String(row.album || "未知专辑"),
    },
    duration: Number(row.duration) || 0,
  };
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
  if (!row) fail("unavailable", "未找到本地文件，请重新扫描曲库");
  const srv = await ensureServer();
  if (!srv) fail("unavailable", helperError || "本地播放服务不可用");

  // 用相对路径拼 URL，避免把绝对路径整段暴露在地址里。
  const root = host.storage.get("localDirRoot") || musicDir();
  let rel = row.path;
  if (root && rel.startsWith(root)) rel = rel.slice(root.length).replace(/^[\/\\]+/, "");
  const encoded = rel.split(/[\/\\]/).map((seg) => encodeURIComponent(seg)).join("/");
  const url = `${srv.base}/track/${encodeURIComponent(key)}/${encoded}?token=${encodeURIComponent(srv.token)}`;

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
    dir: musicDir(),
    count: cachedTracks().length,
    scannedAt: tracksAt,
    serverPort: server?.port || 0,
    error: helperError,
    canSpawn: canSpawn(),
  };
}
