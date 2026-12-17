// 轻量 i18n：本项目界面文案以中文为主，t() 保留占位符替换接口，兼容复用的模块。
export function t(text, vars = {}) {
  let out = String(text ?? "");
  for (const [key, value] of Object.entries(vars || {})) {
    out = out.split(`{${key}}`).join(String(value));
  }
  return out;
}

// boolean 设置项：host.setting 返回 "true" 为真，其余为空。
export function flag(key) {
  return host.setting(key) === "true";
}

// select/text 设置项。
export function setting(key) {
  return String(host.setting(key) ?? "");
}
