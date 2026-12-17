// B站音源：匿名搜索视频 → 取 cid → playurl 拿 DASH 音频直链。
// 严格匹配歌名+歌手+时长，避免把 MV、翻唱、串烧当原曲。
import { budget, getJson } from "./http.js";
import { artistText, keywordVariants, pickMatch } from "../core/match.js";

const SEARCH = "https://api.bilibili.com/x/web-interface/search/type";
const VIEW = "https://api.bilibili.com/x/web-interface/view";
const PLAYURL = "https://api.bilibili.com/x/player/playurl";

const HEADERS = {
  Referer: "https://www.bilibili.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
};

function stripHtml(value) {
  return String(value || "").replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'");
}

// B站搜索结果里歌手常常塞在 title 的「歌手 - 歌名」里，这里尽量拆出来。
function splitTitle(rawTitle) {
  const title = stripHtml(rawTitle).trim();
  const match = /^(.+?)\s*[-–—]\s*(.+)$/.exec(title);
  if (match) return { artist: match[1].trim(), name: match[2].trim() };
  return { artist: "", name: title };
}

async function searchBili(keyword, ctx) {
  const url = `${SEARCH}?search_type=video&keyword=${encodeURIComponent(keyword)}&page=1&order=totalrank`;
  const data = await getJson(url, { headers: HEADERS, timeout: budget(ctx, 9000), deadline: ctx.deadline });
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
    const wantArtist = artistText(track);
    const wantMs = Number(track.duration) || 0;

    for (const keyword of keywordVariants(track)) {
      const rows = await searchBili(keyword, ctx);
      if (!rows.length) continue;

      // 把 B站结果规整成 pickMatch 能吃的形状。
      const normalized = rows.map((row) => {
        const parts = splitTitle(row.title);
        const author = String(row.author || "");
        return {
          ...row,
          _name: parts.name || parts.artist,
          _artist: parts.artist || author,
          _duration: Number(row.duration) || 0, // B站 duration 是 "mm:ss"。
        };
      });

      // B站 duration 形如 "4:29"，转成秒。
      const toSec = (v) => {
        if (typeof v === "number") return v > 10000 ? v / 1000 : v;
        const parts = String(v || "").split(":").map(Number);
        if (parts.some(Number.isNaN)) return 0;
        return parts.reduce((acc, n) => acc * 60 + n, 0);
      };

      const hit = pickMatch(
        normalized,
        (row) => row._name,
        (row) => row._artist,
        (row) => toSec(row._duration),
        track.name,
        wantArtist || "",
        wantMs,
      );
      if (!hit?.bvid) continue;

      // 取 cid。
      const view = await getJson(`${VIEW}?bvid=${encodeURIComponent(hit.bvid)}`, {
        headers: HEADERS,
        timeout: budget(ctx, 8000),
        deadline: ctx.deadline,
      });
      const cid = view?.data?.cid;
      if (!cid) continue;

      // playurl：dash 里取纯音频流（audio 优先，其次 flac/hires 音频）。
      const play = await getJson(
        `${PLAYURL}?bvid=${encodeURIComponent(hit.bvid)}&cid=${cid}&qn=0&fnval=80&fnver=0&fourk=0`,
        { headers: HEADERS, timeout: budget(ctx, 9000), deadline: ctx.deadline },
      );
      const dash = play?.data?.dash;
      const audio = dash?.audio?.length
        ? dash.audio.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0]
        : null;
      const url = String(audio?.baseUrl || audio?.base_url || play?.data?.durl?.[0]?.url || "");
      if (!/^https?:\/\//i.test(url)) continue;

      console.info(`[unlock] bilibili hit ${hit.bvid}: ${stripHtml(hit.title)}`);
      return {
        url: url.replace(/^http:\/\//i, "https://"),
        type: "m4a",
        bitRate: Number(audio?.bandwidth) || 0,
        headers: { Referer: "https://www.bilibili.com/" },
      };
    }
    return null;
  },
};
