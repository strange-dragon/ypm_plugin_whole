// QQ 音乐：搜索走公开的 soso 接口，播放地址经社区镜像（api.vkeys.cn）解析。
// 镜像按 quality 档位取链：10 = 无损 FLAC，8 = 320K MP3，6 = 128K MP3；镜像背后的账号
// 偶尔被风控，此时返回业务错误码，本音源按需降级并在全部失败时抛错交给网关熔断。
import { SourceError, budget, getJson } from "./http.js";
import { artistText, keywordVariants, pickMatch } from "../core/match.js";

const SEARCH = "https://c.y.qq.com/soso/fcgi-bin/client_search_cp";
const LINK = "https://api.vkeys.cn/music/tencent/song/link";
// soso 接口带 Origin 会返回 400，只发 Referer。
const SEARCH_HEADERS = { Referer: "https://y.qq.com/" };
const LINK_HEADERS = { Referer: "https://y.qq.com/" };

const QUALITY_IDS = {
  lossless: [10, 8, 6],
  high: [8, 10, 6],
  standard: [6, 8],
};
const BITRATE = { 10: 0, 8: 320, 6: 128 };

function clean(value) {
  return String(value == null ? "" : value)
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

async function searchQq(keyword, ctx) {
  const url = `${SEARCH}?p=1&n=10&w=${encodeURIComponent(keyword)}&format=json&cr=1&new_json=1`;
  const data = await getJson(url, { headers: SEARCH_HEADERS, timeout: budget(ctx, 9000), deadline: ctx?.deadline });
  const list = data?.data?.song?.list;
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item?.mid || item?.songmid)
    .map((item) => ({
      mid: String(item.mid || item.songmid),
      name: clean(item.title || item.songname || item.name) || "未知曲目",
      artist: (item.singer || []).filter((s) => s?.name).map((s) => clean(s.name)).join(" "),
      duration: Number(item.interval || 0) * 1000,
    }));
}

function extOf(url) {
  const path = String(url || "").split("?")[0];
  const match = /\.(flac|mp3|m4a|aac|ogg)$/i.exec(path);
  return match ? match[1].toLowerCase() : "mp3";
}

function kbpsOf(text) {
  const n = parseFloat(String(text || ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export default {
  id: "qq",
  family: "qq",
  label: "QQ音乐",
  kind: "keyword",

  async resolve(ctx) {
    const track = ctx?.track;
    if (!track?.name) return null;
    const order = QUALITY_IDS[ctx?.quality] || QUALITY_IDS.high;
    for (const keyword of keywordVariants(track)) {
      const rows = await searchQq(keyword, ctx);
      if (!rows.length) continue;
      const hit = pickMatch(rows, (row) => row.name, (row) => row.artist, (row) => row.duration, track.name, artistText(track), track.duration);
      if (!hit) continue;

      let mirrorDown = 0;
      let attempted = 0;
      for (const qid of order) {
        attempted += 1;
        let payload;
        try {
          payload = await getJson(`${LINK}?mid=${encodeURIComponent(hit.mid)}&quality=${qid}`, {
            headers: LINK_HEADERS,
            timeout: budget(ctx, 9000),
            retries: 0,
            deadline: ctx?.deadline,
          });
        } catch (error) {
          // 网络错误 / 5xx：镜像本身不可用，交给网关熔断。
          throw new SourceError(`QQ 音乐镜像不可用：${String(error?.message || error).slice(0, 80)}`);
        }
        const url = String(payload?.data?.url || "");
        if (Number(payload?.code) !== 0 || !/^https?:\/\//i.test(url)) {
          // 110000/110001 是镜像账号被风控，短时间内重试也没用。
          if ([110000, 110001].includes(Number(payload?.code))) mirrorDown += 1;
          continue;
        }
        const secure = url.replace(/^http:\/\//i, "https://");
        const type = extOf(secure);
        const bitRate = kbpsOf(payload?.data?.kbps) || BITRATE[qid] || 0;
        console.info(`[unlock] qq hit ${hit.name}/${hit.artist} q${qid} ${type}`);
        return {
          url: secure,
          type,
          ...(bitRate ? { bitRate } : {}),
        };
      }
      if (mirrorDown > 0 && mirrorDown === attempted) {
        throw new SourceError("QQ 音乐镜像暂时被风控，稍后自动重试");
      }
    }
    return null;
  },
};
