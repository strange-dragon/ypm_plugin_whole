// 网易云发现页数据：每日推荐、排行榜、推荐歌单。
// 全部走匿名 eapi，不需要登录；失败时返回空数组，不阻断页面。
import * as netease from "./netease.js";
import { trackFromSong, playlistFromData } from "./models.js";

const quiet = async (label, fn, fallback) => {
  try { return await fn(); }
  catch (error) { console.warn(`[unlock] ${label}: ${error?.message || error}`); return fallback; }
};

// 每日推荐：匿名也能拿到（实测 /api/v3/discovery/recommend/songs）。
export async function dailySongs() {
  const data = await quiet("daily", () => netease.api("/api/v3/discovery/recommend/songs"), null);
  if (!data) return [];
  // 匿名接口的真实结构是 data.dailySongs。
  const rows = Array.isArray(data.data?.dailySongs)
    ? data.data.dailySongs
    : Array.isArray(data.data) ? data.data : [];
  return rows.map(trackFromSong).filter(Boolean);
}

// 排行榜：/api/toplist 只给歌单元数据，前几名要再取一次详情。
export async function charts(limit = 6) {
  const data = await quiet("toplist", () => netease.api("/api/toplist"), null);
  if (!data) return [];
  const list = Array.isArray(data.list) ? data.list : [];
  const chosen = list.slice(0, limit);
  const playlists = await Promise.all(chosen.map(async (row) => {
    const detail = await quiet(`chart ${row.id}`, () => netease.api("/api/v3/playlist/detail", { id: row.id, n: 5 }), null);
    const playlist = detail?.playlist || row;
    const tracks = (detail?.playlist?.tracks || []).map(trackFromSong).filter(Boolean).slice(0, 5);
    return { ...playlistFromData(playlist), tracks };
  }));
  return playlists.filter(Boolean);
}

// 推荐歌单广场。
export async function playlists(limit = 20) {
  const data = await quiet("playlists", () => netease.api("/api/personalized/playlist", {
    limit, total: true, n: 1000,
  }), null);
  if (!data) return [];
  const rows = Array.isArray(data.result) ? data.result : [];
  return rows.map(playlistFromData).filter(Boolean);
}

// 歌单分类：与网易云歌单广场一致，心情 / 语言 / 类型三组。
export const CATEGORIES = {
  mood: {
    title: "心情",
    default: "伤感",
    items: ["伤感", "安静", "快乐", "治愈", "励志", "甜蜜", "寂寞", "宣泄"],
  },
  lang: {
    title: "语言",
    default: "华语",
    items: ["华语", "欧美", "日语", "韩语", "粤语"],
  },
  genre: {
    title: "曲风",
    default: "流行",
    items: ["流行", "摇滚", "民谣", "电子", "说唱", "爵士", "古典", "轻音乐", "古风", "ACG", "金属", "后摇", "R&B"],
  },
};

// 按分类取歌单（歌单广场 / 心情 / 语言 / 类型）。
export async function playlistByCategory(cat = "全部", { limit = 30, offset = 0 } = {}) {
  const data = await quiet(`playlist ${cat}`, () => netease.api("/api/playlist/list", {
    cat, order: "hot", limit, offset, total: true,
  }), null);
  if (!data) return { playlists: [], total: 0 };
  const rows = Array.isArray(data.playlist) ? data.playlist
    : Array.isArray(data.playlists) ? data.playlists : [];
  return {
    playlists: rows.map(playlistFromData).filter(Boolean),
    total: Number(data.total) || 0,
  };
}

// 新歌速递。
export async function newSongs(limit = 12) {
  const data = await quiet("newsong", () => netease.api("/api/personalized/newsong", {
    type: "recommend", limit, areaId: 0,
  }), null);
  if (!data) return [];
  const rows = Array.isArray(data.result) ? data.result : [];
  return rows.map((row) => row.song).filter(Boolean).map(trackFromSong).filter(Boolean);
}

// 歌单详情（含曲目），供发现页点进歌单用。
export async function playlistDetail(id, uid = "") {
  const data = await netease.api("/api/v6/playlist/detail", { id: String(id), n: 100000, s: 0 });
  const playlist = playlistFromData(data.playlist, uid);
  if (!playlist) return null;
  const entries = data.playlist.trackIds;
  if (!Array.isArray(entries) || !entries.length) return { ...playlist, tracks: playlist.tracks || [] };
  const tracks = new Map((playlist.tracks || []).map(t => [t.id, t]));
  const ids = entries.map(entry => String(entry.id));
  const missing = ids.filter(key => !tracks.has(key));
  for (let i = 0; i < missing.length; i += 200) {
    const batch = await netease.songsByIds(missing.slice(i, i + 200));
    for (const song of batch) {
      const track = trackFromSong(song);
      if (track) tracks.set(track.id, track);
    }
  }
  return { ...playlist, tracks: ids.map(key => tracks.get(key)).filter(Boolean) };
}

// 榜单详情。
export async function chartDetail(id) {
  return playlistDetail(id);
}
