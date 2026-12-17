// 网易云扫码登录：二维码 unikey → 轮询 → 保存 Cookie 与账号信息。
// Cookie 保存在 host.storage("neteaseCookie")，netease.api 每次请求自动带上。
const ORIGIN = "https://music.163.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36";
export const COOKIE_KEY = "neteaseCookie";
const ACCOUNT_KEY = "neteaseAccount";
const POLL_MS = 2000;
const MAX_MS = 9 * 60 * 1000;

function fail(code, message, retryable = false) {
  throw Object.assign(new Error(message), { code, retryable });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function cookieHeader() {
  return String(host.storage.get(COOKIE_KEY) || "");
}

function mergeCookies(existing, response) {
  const map = new Map();
  for (const pair of String(existing || "").split(";")) {
    const i = pair.indexOf("=");
    if (i > 0) map.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  let lines = [];
  try {
    lines = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  } catch (_) {
    lines = [];
  }
  for (const line of lines || []) {
    const first = String(line).split(";")[0];
    const i = first.indexOf("=");
    if (i > 0) map.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function postForm(path, data, timeout = 12000) {
  const cookie = cookieHeader();
  let response;
  try {
    response = await fetch(ORIGIN + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: "https://music.163.com/",
        "User-Agent": UA,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: new URLSearchParams(data).toString(),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (_) {
    fail("failed", "无法连接网易云音乐，请检查网络或稍后重试", true);
  }
  if (Number(response.status) === 429 || Number(response.status) >= 500) {
    fail("failed", `网易云登录服务暂时不可用（HTTP ${response.status}），请稍后重试`, true);
  }
  let json = null;
  try {
    json = await response.json();
  } catch (_) {
    fail("failed", "网易云登录接口返回了无法识别的响应，请稍后重试", true);
  }
  return { response, json: json || {} };
}

// 申请一个登录二维码的 key。
export async function requestKey() {
  const { json } = await postForm("/api/login/qrcode/unikey", { type: "1", csrf_token: "" });
  const key = String(json.unikey || "");
  if (Number(json.code) !== 200 || !key) fail("failed", "获取网易云登录二维码失败，请稍后重试");
  return key;
}

// 轮询扫码状态：800 过期 / 801 等待 / 802 已扫码待确认 / 803 成功。
export async function pollKey(key) {
  const { response, json } = await postForm("/api/login/qrcode/client/login", {
    type: "1",
    key,
    csrf_token: "",
  });
  const code = Number(json.code);
  if (code === 803) {
    const cookie = mergeCookies(cookieHeader(), response);
    const account = {
      id: String(json.userId || ""),
      name: String(json.nickname || "网易云用户"),
      imageUrl: String(json.avatarUrl || ""),
    };
    if (!/MUSIC_U=/.test(cookie) || !account.id) {
      fail("failed", "网易云登录未返回有效的登录凭据，请重试");
    }
    host.storage.set(COOKIE_KEY, cookie);
    host.storage.set(ACCOUNT_KEY, account);
    return { code, account };
  }
  return { code, message: String(json.message || "") };
}

function qrUrl(key) {
  return `https://music.163.com/login?codekey=${key}`;
}

// 扫码登录。最长 9 分钟，期间用 signInPrompt 刷新二维码/状态文字。
export async function signIn() {
  let key = await requestKey();
  const deadline = Date.now() + MAX_MS;
  let scanned = false;
  host.signInPrompt({ qr: qrUrl(key), text: "请用网易云音乐 App 扫码登录" });

  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    let result;
    try {
      result = await pollKey(key);
    } catch (err) {
      if (err && err.code === "failed" && Date.now() + POLL_MS < deadline) continue;
      throw err;
    }
    if (result.code === 803) return result.account;
    if (result.code === 800) {
      key = await requestKey();
      scanned = false;
      host.signInPrompt({ qr: qrUrl(key), text: "二维码已过期，请重新扫码" });
      continue;
    }
    if (result.code === 802 && !scanned) {
      scanned = true;
      host.signInPrompt({ qr: qrUrl(key), text: "已扫码，请在手机上确认登录" });
    }
  }
  fail("failed", "等待扫码超时，请重新登录");
}

export function account() {
  if (!cookieHeader()) return null;
  const saved = host.storage.get(ACCOUNT_KEY);
  if (!saved || !saved.id) return null;
  return {
    id: String(saved.id),
    name: String(saved.name || "网易云用户"),
    imageUrl: String(saved.imageUrl || ""),
  };
}

export function profile() {
  const acc = account();
  if (!acc) fail("signIn", "请先登录网易云音乐");
  return { name: acc.name, imageUrl: acc.imageUrl };
}

export async function signOut() {
  host.storage.remove(COOKIE_KEY);
  host.storage.remove(ACCOUNT_KEY);
}
