// 「能播」不等于「是这首歌」：酷我在没有版权 / 权益时不会报错，而是换成一个约 11 秒的
// 广告，或者一段 120 秒的试听。探测只能证明直链活着，证明不了它是完整曲目。
//
// 这里按音源返回的文件大小和码率估时长，命中下面任一条就判为片段：
//   1. 不足 30 秒 —— 广告；
//   2. 曲目超过 3 分钟，而资源在 100–135 秒之间 —— 酷我固定的 120 秒试听；
//   3. 不足曲目时长的一半 —— 明显的截断。
//
// 不按「接近曲目时长」卡：不同平台同一首歌的版本长度本来就会差（实测酷我 200 秒、
// 网易云 253 秒是同一首），把 80% 当阈值会误杀正常资源。

export function secondsOf(size, bitRate) {
  const bytes = Number(size) || 0;
  const rate = Number(bitRate) || 0;
  if (bytes <= 0 || rate <= 0) return 0;
  return (bytes * 8) / (rate * 1000);
}

export function looksLikePreview(size, bitRate, durationMs) {
  const actual = secondsOf(size, bitRate);
  const expected = (Number(durationMs) || 0) / 1000;
  if (!actual) return false;
  if (actual < 30) return true;
  if (expected > 180 && actual >= 100 && actual <= 135) return true;
  return expected > 60 && actual < expected * 0.5;
}
