// YouTube Music 音源：调用本机 yt-dlp 搜索并取直链。
// 需要 permissions.process 声明 yt-dlp，且用户在插件设置里允许运行本机程序。
// 未授权 / 未安装时返回 null，不影响其他音源。
import { artistText, keywordVariants } from "../core/match.js";

const YTDLP = "yt-dlp";

// 跑一次 yt-dlp，逐行读 stdout，返回解析后的 JSON。
async function runYtdlp(args, timeout) {
  let proc;
  try {
    proc = host.spawn(YTDLP, args);
  } catch (error) {
    throw new Error(`yt-dlp 启动失败：${String(error?.message || error).slice(0, 120)}`);
  }
  const timer = setTimeout(() => {
    try { proc.kill(); } catch (_) {}
  }, timeout);
  const lines = [];
  try {
    for (;;) {
      const line = await proc.readLine();
      if (line == null) break;
      lines.push(line);
    }
    const code = await proc.wait();
    if (code !== 0) {
      const stderr = proc.errorOutput ? String(proc.errorOutput()).slice(0, 300) : "";
      throw new Error(`yt-dlp 退出码 ${code}${stderr ? `: ${stderr}` : ""}`);
    }
    const body = lines.join("\n").trim();
    if (!body) return null;
    return JSON.parse(body);
  } finally {
    clearTimeout(timer);
  }
}

export default {
  id: "ytmusic",
  family: "ytmusic",
  label: "YouTube Music",
  kind: "keyword",

  async resolve(ctx) {
    const track = ctx?.track;
    if (!track?.name) return null;
    // 用户没允许运行本机程序时不尝试，避免每次都抛错拖慢网关。
    if (!flagAllowed()) return null;

    const wantArtist = artistText(track);
    const wantSec = Math.round((Number(track.duration) || 0) / 1000);
    for (const keyword of keywordVariants(track)) {
      const query = `ytsearch5:${keyword} audio`;
      try {
        const info = await runYtdlp([
          "--dump-json",
          "--no-warnings",
          "--no-playlist",
          "--socket-timeout", "10",
          query,
        ], Math.max(12000, Math.min(25000, (ctx.deadline || Date.now() + 20000) - Date.now())));
        if (!info) continue;

        // ytsearch 返回多行 JSON（每行一首）；runYtdlp 合并后可能是数组或单对象。
        const candidates = Array.isArray(info) ? info : [info];
        const pick = candidates.find((row) => {
          const sec = Number(row.duration) || 0;
          if (wantSec && sec && Math.abs(sec - wantSec) > 12) return false;
          const title = String(row.title || "").toLowerCase();
          if (!title.includes(String(track.name || "").toLowerCase().slice(0, 6))) return false;
          return true;
        });
        const chosen = pick || candidates[0];
        if (!chosen?.webpage_url && !chosen?.id) continue;

        const ref = chosen.webpage_url || `https://www.youtube.com/watch?v=${chosen.id}`;
        const stream = await runYtdlp([
          "--dump-single-json",
          "--no-warnings",
          "--no-playlist",
          "--socket-timeout", "10",
          "-f", "bestaudio[ext=m4a]/bestaudio/best",
          ref,
        ], 20000);
        const url = String(stream?.url || "");
        if (!/^https?:\/\//i.test(url)) continue;

        console.info(`[unlock] ytmusic hit: ${String(chosen.title || "").slice(0, 60)}`);
        return {
          url,
          type: "m4a",
          bitRate: Number(stream?.abr) || Number(stream?.bitrate) || 0,
          headers: stream?.http_headers || undefined,
        };
      } catch (error) {
        console.warn(`[unlock] ytmusic failed: ${String(error?.message || error).slice(0, 160)}`);
        return null;
      }
    }
    return null;
  },
};

// host.setting 未在模块顶层调用，避免加载期依赖宿主状态。
function flagAllowed() {
  try {
    return host.setting("ytmusic") === "true";
  } catch (_) {
    return false;
  }
}
