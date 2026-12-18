// 网易云扫码登录：移动端 eapi 取二维码 → 轮询 → 803 抓 Set-Cookie → 校验账号 → 保存。
// 登录链路走 Android 客户端协议（PC eapi 登录易被风控）；Cookie 保存在 host.storage("neteaseCookie")。
import { api } from "./netease.js";

export const COOKIE_KEY = "neteaseCookie";
const ACCOUNT_KEY = "neteaseAccount";
const POLL_MS = 2000;
const MAX_MS = 9 * 60 * 1000;

function fail(code, message) {
  throw Object.assign(new Error(message), { code, retryable: false });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function cookieHeader() {
  return String(host.storage.get(COOKIE_KEY) || "");
}

function qrUrl(key) {
  return `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
}

// 取一个新的二维码 key。type=3 是当前客户端扫码登录用的类型。
async function requestKey() {
  const { result } = await api("/api/login/qrcode/unikey", { type: 3 }, {
    cookie: "",
    client: "mobile",
    raw: true,
    withCookie: true,
    timeout: 12000,
  });
  const key = String(result?.unikey || "");
  if (Number(result?.code) !== 200 || !key) fail("failed", "获取网易云登录二维码失败，请稍后重试");
  return key;
}

// 803 后用登录 Cookie 查账号信息，顺带拿到最终 Cookie。
async function verify(cookie) {
  const { result, cookie: finalCookie } = await api("/api/w/nuser/account/get", {}, {
    cookie,
    client: "mobile",
    raw: true,
    withCookie: true,
    timeout: 12000,
  });
  const profile = result?.profile;
  if (!profile?.userId || !/MUSIC_U=/.test(finalCookie)) {
    fail("failed", "网易云登录未返回有效的登录凭据，请重试");
  }
  return {
    cookie: finalCookie,
    account: {
      id: String(profile.userId),
      name: String(profile.nickname || "网易云用户"),
      imageUrl: String(profile.avatarUrl || ""),
    },
  };
}

// 每次登录一个编号；重新点登录时让上一次轮询停下。
let run = 0;

// 扫码登录。最长 9 分钟，期间用 signInPrompt 刷新二维码/状态文字。
export async function signIn() {
  const my = ++run;
  const alive = () => {
    if (my !== run) fail("failed", "登录已取消");
  };
  const show = (prompt) => {
    alive();
    host.signInPrompt(prompt);
  };
  const deadline = Date.now() + MAX_MS;
  let scanned = false;
  show({ text: "正在获取登录二维码…" });
  try {
    let key = await requestKey();
    alive();
    let qr = qrUrl(key);
    show({ qr, text: "请用网易云音乐 App 扫码登录" });

    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      alive();
      let out;
      try {
        out = await api("/api/login/qrcode/client/login", { key, type: 3 }, {
          cookie: "",
          client: "mobile",
          raw: true,
          withCookie: true,
          timeout: 12000,
        });
      } catch (err) {
        if (err?.code === "failed" && Date.now() + POLL_MS < deadline) continue;
        throw err;
      }
      alive();
      const code = Number(out.result?.code);
      if (code === 803) {
        const { cookie, account } = await verify(out.cookie);
        if (my !== run) fail("failed", "登录已取消");
        host.storage.set(COOKIE_KEY, cookie);
        host.storage.set(ACCOUNT_KEY, account);
        return account;
      }
      if (code === 800) {
        scanned = false;
        show({ text: "二维码已过期，正在刷新…" });
        key = await requestKey();
        alive();
        qr = qrUrl(key);
        show({ qr, text: "二维码已过期，请重新扫码" });
        continue;
      }
      if (code === 802 && !scanned) {
        scanned = true;
        show({ qr, text: "已扫码，请在手机上确认登录" });
      }
      if (code === 8821) {
        fail("failed", "扫码登录被网易云风控拦截，请稍后在官方客户端完成验证再试");
      }
    }
    fail("failed", "等待扫码超时，请重新登录");
  } finally {
    if (my === run) host.signInPrompt();
  }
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
