// 酷我移动端 convert_url2 取址：查询串用自定义 3DES 加密，返回文本里带直链。
import { budget, getText } from "./http.js";
import { findKuwoTrack, ridOf } from "./kuwo-search.js";
import { encryptQuery } from "./kuwo-des.js";

const MOBI_URL = "https://mobi.kuwo.cn/mobi.s";
const SOURCE = "kwplayer_ar_5.1.0.0_B_jiakong_vh.apk";

/**
 * 解析 convert_url2 的文本响应。
 *
 * 无版权 / 无权益时这个接口不报错，而是把资源换成一段约 11 秒的广告：返回体里的
 * `rid` 变成广告自己的 rid（实测 260839262），`bitrate` 从 128 / 320 掉到 1。
 * 只看「有没有 url=」会把广告当成歌播，所以这两个字段都要校验。
 */
export function readMobiReply(textBody, rid) {
  const body = String(textBody || "");
  const url = (/url=(https?:\/\/[^\s\r\n]+)/.exec(body) || [])[1] || "";
  if (!url) return { ok: false, reason: "no-url" };

  const returnedRid = (/rid=(\d+)/.exec(body) || [])[1] || "";
  if (returnedRid && returnedRid !== String(rid)) {
    return { ok: false, reason: `substituted:${returnedRid}` };
  }

  const bitRate = Number((/bitrate=(\d+)/.exec(body) || [])[1]) || 0;
  if (bitRate > 0 && bitRate < 32) return { ok: false, reason: `placeholder:${bitRate}` };

  // 实测把 http 换成 https 后同一 CDN 仍可播放。
  return { ok: true, url: url.replace(/^http:\/\//i, "https://"), bitRate };
}

export default {
  id: "kuwo-mobi",
  family: "kuwo",
  // 酷我版权收紧后主流原曲大多搜不到；自检用移动链路确实在架的一首歌，
  // 避免把「曲库没有」误报成「音源坏了」。
  sample: {
    id: "0",
    name: "可惜没如果",
    artists: [{ id: "", name: "林俊杰" }],
    duration: 298000,
    album: { id: "", name: "" },
  },
  label: "酷我移动",
  kind: "keyword",

  async resolve(ctx) {
    // 搜索兜底的曲目已经带 rid，跳过关键词搜索直接取址。
    const hint = String(ctx?.rid || "");
    const hit = hint ? null : await findKuwoTrack(ctx?.track, ctx);
    const rid = hint || (hit ? ridOf(hit) : "");
    if (!/^\d+$/.test(rid)) return null;
    const query = `corp=kuwo&source=${SOURCE}&p2p=1&type=convert_url2&sig=0&format=mp3&rid=${rid}`;
    const body = await getText(`${MOBI_URL}?f=kuwo&q=${encodeURIComponent(encryptQuery(query))}`, {
      headers: { "User-Agent": "okhttp/3.10.0" },
      timeout: budget(ctx),
    });

    const reply = readMobiReply(body, rid);
    if (!reply.ok) {
      console.warn(`[unlock] kuwo-mobi ${rid}: ${reply.reason}`);
      return null;
    }
    return { url: reply.url, type: "mp3", bitRate: reply.bitRate };
  },
};
