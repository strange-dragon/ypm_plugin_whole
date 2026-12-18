// B站音源：匿名搜索视频 → 取 cid → playurl 拿 DASH 音频直链。
// 标题含歌名与歌手、时长接近原曲才命中，排除伴奏、翻唱、串烧等。
import { budget, getJson } from "./http.js";
import { keywordVariants, normalizeName } from "../core/match.js";

const SEARCH = "https://api.bilibili.com/x/web-interface/search/type";
const SPI = "https://api.bilibili.com/x/frontend/finger/spi";
const VIEW = "https://api.bilibili.com/x/web-interface/view";
const PLAYURL = "https://api.bilibili.com/x/player/playurl";

const HEADERS = {
  Referer: "https://www.bilibili.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
};

function stripHtml(value) {
  return String(value || "").replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'");
}

// 只留文字与数字，用来做标题包含判断（标题里常夹【4K】、符号、空格）。
function compact(value) {
  return String(value || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

// B站的 duration 形如 "4:30" 或秒数。
function toSeconds(value) {
  if (typeof value === "number") return value > 10000 ? Math.round(value / 1000) : Math.round(value);
  const text = String(value || "").trim();
  if (!text) return 0;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return n > 10000 ? Math.round(n / 1000) : n;
  }
  const parts = text.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((sum, n) => sum * 60 + n, 0);
}

// 只有这些 CDN 域名在 plugin.json 的 network 白名单里，探测与播放才不会被拦。
function hostAllowed(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "bilivideo.com" || host.endsWith(".bilivideo.com") || host.endsWith(".bilivideo.cn");
  } catch (_) {
    return false;
  }
}

// 明显不是原曲的版本：伴奏、翻唱、教学、DJ、铃声等直接排除。
const BAD_VERSION = /(伴奏|纯音乐|钢琴|吉他|指弹|古筝|口琴|翻唱|cover|教程|教学|扒谱|简谱|谱|串烧|dj|remix|舞曲|广场舞|铃声|试听|改编|变速|加速|降调|慢放|slowed|nightcore|8d|电台|朗读)/i;

// B站标题带一堆修饰词，不能用严格相等的匹配；用「包含歌名+歌手+时长接近」打分挑最像原曲的。
function pickBiliRow(rows, track) {
  const wantName = compact(normalizeName(track.name));
  if (!wantName) return null;
  const artists = (track.artists || []).map((a) => compact(a.name)).filter(Boolean);
  const wantSec = Math.round((Number(track.duration) || 0) / 1000);
  let best = null;
  for (const row of rows) {
    if (!row?.bvid) continue;
    const title = stripHtml(row.title).trim();
    if (!title || BAD_VERSION.test(title)) continue;
    const plain = compact(title);
    if (!plain.includes(wantName)) continue;
    if (artists.length && !artists.some((a) => plain.includes(a))) continue;
    const sec = toSeconds(row.duration);
    if (!sec) continue;
    if (wantSec && Math.abs(sec - wantSec) > 12) continue;
    let score = 0;
    if (artists.length) score += 3;
    if (plain.startsWith(wantName)) score += 2;
    if (title.includes(`《${track.name}》`)) score += 1;
    if (wantSec && Math.abs(sec - wantSec) <= 2) score += 4;
    if (best == null || score > best.score) best = { row, score };
  }
  return best?.row || null;
}

// 搜索接口对没有游客指纹的请求容易返回 412，先取一次 buvid3 并缓存。
let cachedBuvid = "";
async function buvid(ctx) {
  if (cachedBuvid) return cachedBuvid;
  cachedBuvid = String(host.storage.get("bilibiliBuvid") || "");
  if (cachedBuvid) return cachedBuvid;
  try {
    const data = await getJson(SPI, {
      headers: HEADERS,
      timeout: budget(ctx, 6000),
      deadline: ctx?.deadline,
    });
    const id = String(data?.data?.b_3 || "");
    if (id) {
      cachedBuvid = id;
      host.storage.set("bilibiliBuvid", id);
    }
  } catch (_) {}
  return cachedBuvid;
}

async function searchBili(keyword, ctx) {
  const buvid3 = await buvid(ctx);
  const headers = buvid3
    ? { ...HEADERS, Cookie: `buvid3=${buvid3}; b_nut=${Math.floor(Date.now() / 1000)}` }
    : HEADERS;
  const url = `${SEARCH}?search_type=video&keyword=${encodeURIComponent(keyword)}&page=1&order=totalrank`;
  const data = await getJson(url, { headers, timeout: budget(ctx, 9000), deadline: ctx.deadline });
  const list = data?.data?.result;
  return Array.isArray(list) ? list : [];
}

export default {
  id: "bilibili",
  family: "bilibili",
  label: "B站",
  kind: "keyword",

  async resolve(ctx) {
    const track = ctx?.track;
    if (!track?.name) return null;
    for (const keyword of keywordVariants(track)) {
      const rows = await searchBili(keyword, ctx);
      if (!rows.length) continue;

      const hit = pickBiliRow(rows, track);
      if (!hit?.bvid) continue;

      // 取 cid。
      const buvid3 = await buvid(ctx);
      const authHeaders = buvid3
        ? { ...HEADERS, Cookie: `buvid3=${buvid3}; b_nut=${Math.floor(Date.now() / 1000)}` }
        : HEADERS;
      const view = await getJson(`${VIEW}?bvid=${encodeURIComponent(hit.bvid)}`, {
        headers: authHeaders,
        timeout: budget(ctx, 8000),
        deadline: ctx.deadline,
      });
      const cid = view?.data?.cid;
      if (!cid) continue;

      // playurl：fnval=4048 打开全部音视频能力（DASH/HDR/4K/杜比/8K 等），
      // dash.audio 是普通音轨（最高 30280 约 192K），dash.flac.audio / dash.dolby.audio 是
      // Hi-Res 无损与杜比音轨，有则优先按带宽取最高。
      const play = await getJson(
        `${PLAYURL}?bvid=${encodeURIComponent(hit.bvid)}&cid=${cid}&qn=0&fnval=4048&fnver=0&fourk=0`,
        { headers: authHeaders, timeout: budget(ctx, 9000), deadline: ctx.deadline },
      );
      const dash = play?.data?.dash;
      // B 站给的 baseUrl 常是 PCDN 节点（不在插件域名白名单里，探测和播放都会被拦），
      // 优先挑白名单内的 *.bilivideo.com / *.mcdn.bilivideo.cn 线路（通常在 backupUrl 里）。
      const audios = [
        ...(Array.isArray(dash?.audio) ? dash.audio : []),
        ...(dash?.flac?.audio ? [].concat(dash.flac.audio) : []),
        ...(dash?.dolby?.audio ? [].concat(dash.dolby.audio) : []),
      ];
      const streams = [];
      for (const audio of audios) {
        if (!audio) continue;
        const mime = String(audio.mimeType || audio.mime_type || "").toLowerCase();
        const codecs = String(audio.codecs || "").toLowerCase();
        const urls = [audio.baseUrl || audio.base_url, ...(audio.backupUrl || audio.backup_url || [])];
        for (const u of urls) {
          const url = String(u || "").replace(/^http:\/\//i, "https://");
          if (/^https:\/\//i.test(url)) streams.push({ url, bandwidth: Number(audio.bandwidth) || 0, mime, codecs });
        }
      }
      streams.sort((a, b) => b.bandwidth - a.bandwidth);
      const picked = streams.find((item) => hostAllowed(item.url)) || streams[0] || null;
      const url = picked?.url || String(play?.data?.durl?.[0]?.url || "");
      if (!/^https?:\/\//i.test(url)) continue;
      const flacLike = /flac/i.test(picked?.mime || "") || /flac/i.test(picked?.codecs || "");
      const type = flacLike ? "flac" : "m4a";

      console.info(`[unlock] bilibili hit ${hit.bvid}: ${stripHtml(hit.title)} (${type} ${Math.round((picked?.bandwidth || 0) / 1000)}kbps)`);
      return {
        url,
        type,
        bitRate: picked?.bandwidth || 0,
        headers: { Referer: "https://www.bilibili.com/" },
      };
    }
    return null;
  },
};
