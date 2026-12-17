// 音源网关：网易云免费直链 → 酷我(移动/波点) → B站 → YT Music(yt-dlp)。
// 逐个解析候选地址 → 播放前探测 → 自动回退；带缓存、熔断、并发合并。
import { flag } from "./i18n.js";
import { probe } from "./core/probe.js";
import { cachedStream, clearStream, recentFailure, rememberFailure, rememberStream } from "./core/cache.js";
import * as health from "./core/health.js";
import { classify } from "./core/quality.js";
import { songUrl } from "./netease.js";

import kuwoMobi from "./sources/kuwo-mobi.js";
import kuwoBodian from "./sources/kuwo-bodian.js";
import bilibili from "./sources/bilibili.js";
import ytmusic from "./sources/ytmusic.js";

const BUDGET_MS = 45000; // stream 宿主上限 60s，留余量给探测。
const VERIFY_FRESH_MS = 2 * 60 * 1000;

const ALL = [kuwoMobi, kuwoBodian, bilibili, ytmusic];
const inflight = new Map();

function unavailable(message, attempts = []) {
  const error = new Error(message);
  error.code = "unavailable";
  error.attempts = attempts;
  return error;
}

function toAudioStream(found, requested) {
  const type = String(found.type || "mp3").toLowerCase();
  const bitRate = Number(found.bitRate) || 0;
  let quality = requested;
  if (type.includes("flac")) quality = "lossless";
  // classify 的码率单位是 kbps，音源返回有 bps(320000) 和 kbps(320) 两种，统一换算。
  else if (bitRate > 0) quality = classify(bitRate >= 10000 ? bitRate / 1000 : bitRate, type);
  else if (requested === "lossless") quality = "high";
  return {
    url: found.url,
    type,
    quality,
    ...(bitRate ? { bitRate } : {}),
    ...(Number(found.size) ? { size: Number(found.size) } : {}),
    ...(found.headers ? { headers: found.headers } : {}),
  };
}

export function resolveStream(options = {}) {
  const key = `${String(options?.track?.id || "")}:${String(options?.quality || "")}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const task = resolveOnce(options).finally(() => {
    if (inflight.get(key) === task) inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

function orderedProviders() {
  const disabled = {
    kuwo: flag("disableKuwo"),
    bilibili: flag("disableBilibili"),
    ytmusic: flag("disableYtmusic"),
  };
  return ALL.filter((p) => !disabled[p.family]);
}

async function resolveOnce({ track, quality = "high" } = {}) {
  const trackId = String(track?.id || "");
  if (!trackId) throw unavailable("无效的歌曲编号");
  const requested = quality || "high";
  const verify = !flag("skipVerify");
  const deadline = Date.now() + BUDGET_MS;

  // 1. 网易云自身免费直链：最快、音质最好，能用就直接用。
  try {
    const own = await songUrl(trackId, requested);
    if (own.url) {
      const stream = toAudioStream(own, requested);
      if (!verify || (await probe(stream.url, { timeout: 6000 })).ok) {
        rememberStream(trackId, requested, { stream, provider: "netease", verifiedAt: verify ? Date.now() : 0 });
        console.info(`[unlock] ${trackId} <- netease ${stream.quality}`);
        return stream;
      }
    }
  } catch (error) {
    console.warn(`[unlock] netease url failed: ${error?.message || error}`);
  }

  // 2. 短时缓存直链命中。
  const cached = cachedStream(trackId, requested);
  if (cached) {
    if (!verify || Date.now() - (cached.verifiedAt || cached.at) < VERIFY_FRESH_MS) return cached.stream;
    if ((await probe(cached.stream.url, { timeout: 6000 })).ok) {
      rememberStream(trackId, requested, { ...cached, verifiedAt: Date.now() });
      return cached.stream;
    }
    clearStream(trackId, requested);
  }

  // 3. 刚失败过的歌短时间直接失败，避免连续点播反复打音源。
  const failed = recentFailure(trackId, requested);
  if (failed) throw unavailable("没有可用音源，请稍后重试", failed.reason ? [failed.reason] : []);

  const providers = orderedProviders();
  if (!providers.length) throw unavailable("所有音源都被停用，请在插件设置里至少启用一个");

  const attempts = [];
  for (const provider of providers) {
    if (Date.now() >= deadline) {
      attempts.push(`${provider.label}:超时`);
      break;
    }
    if (!health.available(provider.id)) {
      attempts.push(`${provider.label}:冷却中`);
      continue;
    }
    const started = Date.now();
    try {
      const found = await provider.resolve({ track, quality: requested, deadline });
      if (!found?.url) {
        health.recordMiss(provider.id);
        attempts.push(`${provider.label}:未命中`);
        continue;
      }
      if (verify) {
        const verdict = await probe(found.url, {
          timeout: Math.max(2500, Math.min(6000, deadline - Date.now())),
        });
        if (!verdict.ok) {
          health.recordFailure(provider.id, `probe ${verdict.reason || verdict.status || "failed"}`);
          attempts.push(`${provider.label}:直链不可用`);
          console.warn(`[unlock] ${provider.id} probe failed: ${verdict.reason || verdict.status}`);
          continue;
        }
      }
      const stream = toAudioStream(found, requested);
      health.recordSuccess(provider.id, Date.now() - started);
      rememberStream(trackId, requested, {
        stream,
        provider: provider.id,
        verifiedAt: verify ? Date.now() : 0,
      });
      console.info(`[unlock] ${trackId} <- ${provider.id} ${stream.quality} ${stream.type} ${Date.now() - started}ms`);
      return stream;
    } catch (error) {
      health.recordFailure(provider.id, error?.message || error);
      attempts.push(`${provider.label}:${String(error?.message || error).slice(0, 80)}`);
      console.warn(`[unlock] ${provider.id} failed: ${error?.message || error}`);
    }
  }

  rememberFailure(trackId, requested, attempts.join("; "));
  throw unavailable("没有可用音源，请稍后重试", attempts);
}
