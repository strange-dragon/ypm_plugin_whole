// 播放前校验候选直链：HEAD 优先，被拒绝时用 1 字节 Range GET 兜底。
// 过期签名常见的表现是 403/404 或返回 HTML 错误页，都判为不可用。
import { normalizeUrl } from "./url.js";

const AUDIO_TYPE = /^(audio\/|video\/|application\/(octet-stream|binary-octet-stream|x-flac|x-ogg|ogg|mpeg|mp4|force-download|download))/i;

function header(response, name) {
  const headers = response?.headers;
  if (!headers) return "";
  if (typeof headers.get === "function") return String(headers.get(name) || "");
  return String(headers[name] || "");
}

function judge(response, via) {
  const status = Number(response?.status || 0);
  if (!status) return { ok: false, retry: via === "head", reason: "no-response" };
  if ([403, 405, 501].includes(status)) return { ok: false, retry: via === "head", status, reason: "head-blocked" };
  if (status !== 200 && status !== 206) return { ok: false, retry: false, status, reason: `http-${status}` };
  const type = header(response, "content-type").toLowerCase();
  const length = Number(header(response, "content-length") || 0);
  // 有类型就只认音视频 / 明确的可下载类型，避免把图片、PDF、HTML 错误页当成音频。
  if (type) {
    if (AUDIO_TYPE.test(type)) return { ok: true, status, type, length };
    return { ok: false, retry: via === "head", status, type, reason: "not-audio" };
  }
  // 没有类型但给了长度，或 2xx 什么都没有：宁可采信，避免误杀正常 CDN。
  return { ok: true, status, type, length, ...(length ? {} : { weak: true }) };
}

// 有些 CDN（如 QQ 音乐）把音频的 Content-Type 写成 application/x-www-form-urlencoded，
// 但内容确实是音频。这种情况再读前 8 个字节里的文件头（fLaC / ID3 / MPEG / OggS / ftyp / RIFF）确认。
const REJECT_TYPE = /(text\/html|application\/json|text\/xml|application\/xml)/i;

async function looksLikeAudio(url, headers, timeout) {
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { ...(headers || {}), Range: "bytes=0-7" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status !== 200 && response.status !== 206) return false;
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.length < 2) return false;
    if (buffer[0] === 0x66 && buffer[1] === 0x4c && buffer[2] === 0x61 && buffer[3] === 0x43) return true; // fLaC
    if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return true; // ID3
    if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true; // MPEG 帧同步
    if (buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53) return true; // OggS
    if (buffer.length >= 8 && buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) return true; // ftyp
    if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) return true; // RIFF
    return false;
  } catch (_) {
    return false;
  }
}

export async function probe(rawUrl, { timeout = 6000, headers } = {}) {
  const url = normalizeUrl(rawUrl);
  if (!url) return { ok: false, reason: "invalid-url", ms: 0 };
  const started = Date.now();
  let head = null;
  try {
    head = await fetch(url, {
      method: "HEAD",
      ...(headers ? { headers } : {}),
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
  } catch (_) {
    head = null;
  }
  let verdict = head ? judge(head, "head") : { ok: false, retry: true, reason: "head-error" };
  if (!verdict.ok && verdict.retry) {
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { ...(headers || {}), Range: "bytes=0-0" },
        redirect: "follow",
        signal: AbortSignal.timeout(timeout),
      });
      verdict = judge(response, "range");
    } catch (_) {
      verdict = { ok: false, reason: "range-error" };
    }
  }
  // Content-Type 不是音频但也不是 HTML/JSON/XML 错误页时，用文件头再确认一次。
  if (
    !verdict.ok
    && verdict.reason === "not-audio"
    && (verdict.status === 200 || verdict.status === 206)
    && !REJECT_TYPE.test(String(verdict.type || ""))
    && (await looksLikeAudio(url, headers, Math.max(2000, Math.min(timeout, 4000))))
  ) {
    verdict = { ...verdict, ok: true, magic: true };
  }
  return { ...verdict, url, ms: Date.now() - started };
}
