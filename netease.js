// 网易云 eapi 客户端：eapi 加密参数。未登录走匿名，登录后自动带扫码登录保存的 Cookie。
// eapi 客户端写法：搜索/详情/歌词/播放地址。
import { t } from "./i18n.js";
import { trackFromSong, albumFromData, artistFromData, playlistFromData } from "./models.js";

const KEY = "e82ckenh8dichen8";
const SEP = "-36cd479b6b5-";

// 两类客户端协议：普通接口走 PC eapi；登录走 Android 客户端 eapi（PC 登录接口容易被风控）。
const CLIENTS = {
  pc: {
    origin: "https://interfacepc.music.163.com",
    headers: {
      os: "pc",
      appver: "3.1.11",
      versioncode: "140",
      osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
      channel: "netease",
      resolution: "1920x1080",
    },
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
  },
  mobile: {
    origin: "https://interface.music.163.com",
    headers: {
      os: "android",
      appver: "9.2.10",
      versioncode: "170",
      osver: "14",
      channel: "netease",
      resolution: "1080x2400",
    },
    ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  },
};

function nmtid() {
  let value = host.storage.get("neteaseNmtid");
  if (!value) {
    value = host.crypto.md5(`nmtid:${Date.now()}:${Math.random()}`);
    host.storage.set("neteaseNmtid", value);
  }
  return String(value);
}

export function fail(code, message, retryable = false) {
  throw Object.assign(new Error(t(message)), { code, retryable });
}

export function numericId(value) {
  const text = String(value ?? "");
  if (!/^\d+$/.test(text)) fail("unavailable", "无效的歌曲编号");
  return text;
}

let cachedDeviceId = null;
function deviceId() {
  if (cachedDeviceId) return cachedDeviceId;
  cachedDeviceId = host.storage.get("deviceId");
  if (!cachedDeviceId) {
    cachedDeviceId = host.crypto.md5(`${Date.now()}:${Math.random()}`);
    host.storage.set("deviceId", cachedDeviceId);
  }
  return String(cachedDeviceId);
}

// Cookie 字符串与 Set-Cookie 头互转：登录流程需要抓取 803 响应里的 MUSIC_U。
export function cookieJar(cookie) {
  const jar = {};
  for (const part of String(cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) jar[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return jar;
}

export function mergeCookies(base, lines = []) {
  const jar = cookieJar(base);
  for (const line of lines || []) {
    const first = String(line).split(";")[0];
    const i = first.indexOf("=");
    if (i > 0) jar[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  }
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
}

function setCookieLines(response) {
  try {
    if (typeof response.headers.getSetCookie === "function") return response.headers.getSetCookie() || [];
    const raw = response.headers.get("set-cookie");
    return raw ? [raw] : [];
  } catch (_) {
    return [];
  }
}

// eapi：签名 + AES-128-ECB，全部由宿主 host.crypto 提供。
// options: cookie 指定本次请求的 Cookie；raw 不校验业务 code；withCookie 一并返回合并后的 Cookie；
//          client = "pc" | "mobile" 选择协议头（登录用 mobile）。
export async function api(path, data = {}, { timeout = 15000, cookie: cookieOverride, raw = false, withCookie = false, client = "pc" } = {}) {
  if (!/^\/api\/[A-Za-z0-9/_-]+$/.test(path)) fail("failed", "无效的接口路径");
  const profile = CLIENTS[client] || CLIENTS.pc;
  const stored = cookieOverride === undefined ? String(host.storage.get("neteaseCookie") || "") : String(cookieOverride || "");
  const jar = cookieJar(stored);
  // 移动端 eapi 请求时带上设备 Cookie，头里也同步这些字段。
  const attached = profile === CLIENTS.mobile
    ? mergeCookies(stored, [
      `os=${profile.headers.os}`,
      `appver=${profile.headers.appver}`,
      `deviceId=${deviceId()}`,
      `NMTID=${nmtid()}`,
    ])
    : stored;
  const header = {
    ...profile.headers,
    deviceId: deviceId(),
    __csrf: jar.__csrf || "",
    requestId: `${Date.now()}_${Math.floor(Math.random() * 10000)}`,
    ...cookieJar(attached),
  };
  const json = JSON.stringify({ ...data, header });
  const digest = host.crypto.md5(`nobody${path}use${json}md5forencrypt`);
  const params = host.crypto.aesEcbEncrypt(KEY, `${path}${SEP}${json}${SEP}${digest}`);

  let response;
  try {
    response = await fetch(profile.origin + path.replace(/^\/api\//, "/eapi/"), {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: "https://music.163.com/",
        "User-Agent": profile.ua,
        ...(attached ? { Cookie: attached } : {}),
      },
      body: new URLSearchParams({ params }).toString(),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (_) {
    fail("failed", "无法连接网易云音乐，请检查网络或稍后重试", true);
  }

  const status = Number(response.status);
  if (status === 401) fail("unavailable", "网易云接口要求登录，请先在插件里扫码登录");
  if (status < 200 || status >= 300) {
    fail("failed", t("网易云服务暂时不可用（HTTP {status}），请稍后重试", { status }), status === 429 || status >= 500);
  }
  let result;
  try {
    result = await response.json();
  } catch (_) {
    fail("failed", "网易云返回了无法识别的响应，请稍后重试", true);
  }
  const merged = mergeCookies(stored, setCookieLines(response));
  const code = Number(result.code ?? 200);
  if (!raw && code !== 200) {
    if ([301, 302, 401].includes(code)) fail("unavailable", "网易云接口要求登录或已限制访问");
    if (code === -462 || code === 405) fail("failed", "网易云要求安全验证，请稍后重试");
    fail("failed", t("网易云请求失败（{code}）：{message}", {
      code,
      message: String(result.message || result.msg || "请稍后重试").slice(0, 160),
    }));
  }
  return withCookie ? { result, cookie: merged } : result;
}

// 搜索：kind = tracks / albums / artists / playlists，type 对应网易云搜索类型。
const SEARCH_TYPE = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };
const SEARCH_COUNT = { tracks: "songCount", albums: "albumCount", artists: "artistCount", playlists: "playlistCount" };

export async function search({ query, kind = "tracks", offset = 0, limit = 30 } = {}) {
  const keyword = String(query || "").trim();
  if (!keyword) return { tracks: [], more: false };
  const type = SEARCH_TYPE[kind] || 1;
  const start = Math.max(0, Number(offset) || 0);
  const size = Math.min(60, Math.max(1, Number(limit) || 30));
  const data = await api("/api/cloudsearch/pc", { s: keyword, type, offset: start, limit: size, total: true });
  const result = data.result || {};
  const total = Number(result[SEARCH_COUNT[kind]] || 0);
  const done = (list, count) => ({
    more: Boolean(result.hasMore) || start + list.length < count,
    ...(count ? { total: count } : {}),
  });
  if (kind === "tracks") {
    const list = (result.songs || []).map(trackFromSong).filter(Boolean);
    return { tracks: list, ...done(list, total) };
  }
  if (kind === "albums") {
    const list = (result.albums || []).map(albumFromData).filter(Boolean);
    return { albums: list, ...done(list, total) };
  }
  if (kind === "artists") {
    const list = (result.artists || []).map(artistFromData).filter(Boolean);
    return { artists: list, ...done(list, total) };
  }
  if (kind === "playlists") {
    const list = (result.playlists || []).map(playlistFromData).filter(Boolean);
    return { playlists: list, ...done(list, total) };
  }
  return { [kind]: [], more: false };
}

// 歌曲详情：批量取 song，用于 stream 时补全歌名/歌手/时长。
export async function songsByIds(ids) {
  const list = (ids || []).map((id) => ({ id: numericId(id) }));
  if (!list.length) return [];
  const data = await api("/api/v3/song/detail", { c: JSON.stringify(list) });
  return Array.isArray(data.songs) ? data.songs.filter(Boolean) : [];
}

export async function songById(id) {
  const songs = await songsByIds([id]);
  return songs[0] || null;
}

// 歌词：匿名接口，返回 LRC 与翻译。
export async function lyrics(id) {
  const songId = numericId(id);
  const data = await api("/api/song/lyric", { id: songId, lv: 1, kv: 1, tv: 1 });
  return {
    lrc: String(data.lrc?.lyric || ""),
    translation: String(data.tlyric?.lyric || ""),
  };
}

// 播放地址：优先用网易云自身免费直链。
// 返回 { url, blocked } —— blocked 表示 VIP/版权/试听，应交给换源链路。
export async function songUrl(id, quality = "high") {
  const songId = numericId(id);
  const br = quality === "lossless" ? 999000 : quality === "standard" ? 128000 : 320000;
  let data;
  try {
    data = await api("/api/song/enhance/player/url", { ids: `[${songId}]`, br, withAlias: "false" }, { timeout: 12000 });
  } catch (_) {
    return { url: "", blocked: true };
  }
  const item = (data.data || [])[0] || {};
  const url = String(item.url || "");
  const blocked = !url
    || Number(item.code || 0) !== 200
    // freeTrialInfo 存在 = 试听片段，不能当完整曲目播。
    || Boolean(item.freeTrialInfo)
    // fee=1 会员 / fee=2 数字专辑 / fee=4 付费，且没有有效 url。
    || [1, 2, 4].includes(Number(item.fee || 0)) && !url;
  return {
    url: blocked ? "" : url,
    blocked,
    type: /\.(flac|m4a|ogg|mp3)/i.exec(url)?.[1]?.toLowerCase() || "mp3",
    bitRate: Number(item.br) || 0,
    size: Number(item.size) || 0,
  };
}

// 登录后：用户歌单（创建 + 收藏，含「我喜欢的音乐」）。
export async function userPlaylists(uid) {
  const rows = new Map();
  for (let offset = 0; offset < 100000;) {
    const data = await api("/api/user/playlist", {
      uid: numericId(uid), limit: 1000, offset, includeVideo: false,
    });
    if (!Array.isArray(data.playlist)) throw new Error("网易云歌单数据无效");
    const before = rows.size;
    for (const row of data.playlist) {
      if (row?.id) rows.set(String(row.id), row);
    }
    if (!data.more || rows.size === before) break;
    offset += data.playlist.length;
  }
  return [...rows.values()];
}

export async function setLiked(id, on) {
  const trackId = Number(numericId(id));
  if (!Number.isSafeInteger(trackId) || trackId <= 0) throw new Error("无效的歌曲编号");
  await api("/api/radio/like", { alg: "itembased", trackId, like: on, time: "3" });
}

// 登录后：红心歌曲 ID 列表。
export async function likedIds(uid) {
  const data = await api("/api/song/like/get", { uid: numericId(uid) });
  const list = data.ids ?? data.data?.ids;
  if (!Array.isArray(list)) throw new Error("网易云红心列表数据无效");
  return list.map(String);
}
