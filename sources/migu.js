// 咪咕音乐：匿名的搜索与 H5 listen-url 取址。公开接口最高给到 320K MP3
// （SQ 标识下的 H5 链接仍是 128K 路径，把路径里的码率段换成 320 段后 CDN 返回 320K 文件）。
// 匹配沿用 match.js 的严格规则：歌名 + 歌手 + 版本限定语，避免翻唱和 Live。
import { budget, getJson } from "./http.js";
import { artistText, keywordVariants, pickMatch } from "../core/match.js";

const SEARCH = "https://c.musicapp.migu.cn/v1.0/content/search_all.do";
const LISTEN = "https://c.musicapp.migu.cn/strategy/listen-url/h5/v2.4";

const HEADERS = {
  Origin: "https://h5.nf.migu.cn",
  Referer: "https://h5.nf.migu.cn/",
  Accept: "application/json, text/plain, */*",
  ua: "Android_migu",
  version: "6.8.8",
  channel: "014021I",
  subchannel: "014021I",
};

// listen-url 的响应体用固定密钥做逐字节混淆（头两字节 0xAB 0xCD 时）。
const XOR_KEY = "Jk8qzuePiJ1qE3mDYhLQ3T73DtDoAhLP";

function clean(value) {
  return String(value == null ? "" : value)
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function utf8Decode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i++];
    if (b < 0x80) {
      out += String.fromCharCode(b);
    } else if (b >= 0xc0 && b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
    } else if (b >= 0xe0 && b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    } else if (b >= 0xf0) {
      const cp = (((b & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

function decodeBody(bytes) {
  if (bytes[0] === 0xab && bytes[1] === 0xcd) {
    const seed = bytes[3];
    const out = new Uint8Array(Math.max(0, bytes.length - 4));
    for (let i = 0; i < out.length; i += 1) {
      out[i] = (bytes[i + 4] + seed - XOR_KEY.charCodeAt(i % XOR_KEY.length)) & 0xff;
    }
    return utf8Decode(out);
  }
  return utf8Decode(bytes);
}

// 接口里的音频格式清单：LQ / PQ / HQ / SQ / ZQ ...
function formatsOf(item) {
  const raw = [...(item.rateFormats || []), ...(item.newRateFormats || []), ...(item.audioFormats || [])];
  const seen = new Set();
  const list = [];
  for (const format of raw) {
    const flag = String(format?.formatType || "");
    const resType = String(format?.resourceType || "");
    if (!flag || !resType || flag === "Z3D" || seen.has(flag)) continue;
    seen.add(flag);
    list.push({ flag, resType, size: parseFloat(String(format.size || format.androidSize || "0")) || 0 });
  }
  return list;
}

const RANK = {
  lossless: ["HQ", "SQ", "ZQ", "PQ", "LQ"],
  high: ["HQ", "SQ", "ZQ", "PQ", "LQ"],
  standard: ["PQ", "LQ", "HQ"],
};

// 咪咕搜索不返回时长，匹配只依靠歌名、歌手与版本限定语。
async function searchMigu(keyword, ctx) {
  const url = `${SEARCH}?text=${encodeURIComponent(keyword)}&pageNo=1&pageSize=10&isCopyright=1&sort=1`
    + `&searchSwitch=${encodeURIComponent(JSON.stringify({ song: 1, album: 0, singer: 0, tagSong: 1, mvSong: 0, bestShow: 1 }))}`;
  const data = await getJson(url, { headers: HEADERS, timeout: budget(ctx, 9000), deadline: ctx?.deadline });
  const items = Array.isArray(data?.songResultData?.result) ? data.songResultData.result : [];
  return items
    .filter((item) => item?.contentId && item?.copyrightId)
    .map((item) => ({
      id: String(item.contentId),
      name: clean(item.name || item.songName) || "未知曲目",
      artist: (item.singers || []).filter((s) => s?.name).map((s) => clean(s.name)).join(" "),
      copyrightId: String(item.copyrightId),
      formats: formatsOf(item),
    }));
}

async function listenUrl(format, row, ctx) {
  const query = [
    `contentId=${encodeURIComponent(row.id)}`,
    `copyrightId=${encodeURIComponent(row.copyrightId)}`,
    `resourceType=${encodeURIComponent(format.resType)}`,
    "netType=01",
    `toneFlag=${encodeURIComponent(format.flag)}`,
    "scene=",
    `lowerQualityContentId=${encodeURIComponent(row.id)}`,
  ].join("&");
  let response;
  try {
    response = await fetch(`${LISTEN}?${query}`, {
      headers: { ...HEADERS, "Content-Type": "application/json;charset=UTF-8", birth: "h5page", signature: "1" },
      signal: AbortSignal.timeout(Math.max(1500, budget(ctx, 9000))),
    });
  } catch (error) {
    throw new Error(`咪咕取址失败：${String(error?.message || error).slice(0, 80)}`);
  }
  if (!response.ok) return { url: "", bitRate: 0 };
  const bytes = new Uint8Array(await response.arrayBuffer());
  let payload;
  try {
    payload = JSON.parse(decodeBody(bytes));
  } catch (_) {
    return { url: "", bitRate: 0 };
  }
  const raw = String(payload?.data?.url || "");
  if (!/^https?:\/\//i.test(raw)) return { url: "", bitRate: 0 };
  let url = raw.replace(/^http:\/\//i, "https://");
  // H5 链接只返回 128K 资源路径；取 HQ 及以上档位时把路径换成 320K 段，CDN 会返回 320K 文件。
  const upscale = format.flag !== "PQ" && format.flag !== "LQ";
  if (upscale) url = url.replace(/\/MP3_128_16_Stero\//, "/MP3_320_16_Stero/");
  const bitRate = upscale ? (url.includes("/MP3_320_16_Stero/") ? 320 : 128) : format.flag === "LQ" ? 64 : 128;
  return { url, bitRate };
}

export default {
  id: "migu",
  family: "migu",
  label: "咪咕",
  kind: "keyword",

  async resolve(ctx) {
    const track = ctx?.track;
    if (!track?.name) return null;
    for (const keyword of keywordVariants(track)) {
      const rows = await searchMigu(keyword, ctx);
      if (!rows.length) continue;
      const hit = pickMatch(rows, (row) => row.name, (row) => row.artist, () => 0, track.name, artistText(track), track.duration);
      if (!hit) continue;
      const order = RANK[ctx?.quality] || RANK.high;
      const sorted = [...hit.formats].sort((a, b) => {
        const ai = order.indexOf(a.flag);
        const bi = order.indexOf(b.flag);
        return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
      });
      for (const format of sorted) {
        const found = await listenUrl(format, hit, ctx);
        if (!found.url) continue;
        console.info(`[unlock] migu hit ${hit.name}/${hit.artist} ${format.flag}`);
        return { url: found.url, type: "mp3", bitRate: found.bitRate };
      }
    }
    return null;
  },
};
