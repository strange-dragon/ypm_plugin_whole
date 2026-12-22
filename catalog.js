// 网易云发现页数据：每日推荐、排行榜、推荐歌单。
// 全部走匿名 eapi，不需要登录；失败时返回空数组，不阻断页面。
import * as netease from "./netease.js";
import { trackFromSong, playlistFromData, albumFromData, artistFromData } from "./models.js";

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
export async function cloudAlbum(id, signedIn) {
  const [data, status] = await Promise.all([
    netease.api(`/api/v1/album/${id}`),
    signedIn ? netease.api("/api/album/detail/dynamic", { id }).catch(() => null) : null,
  ]);
  const info = data.album;
  const album = albumFromData(info);
  if (!album) throw new Error("网易云专辑不存在");
  album.saved = Boolean(status?.isSub ?? info.subscribed ?? info.isSub);
  const songs = data.songs?.length ? data.songs : info.songs || [];
  const tracks = new Map();
  function append(rows) {
    for (const row of rows) {
      const track = trackFromSong(row);
      if (track && !tracks.has(track.id)) tracks.set(track.id, track);
    }
  }
  append(songs);
  // Older responses sometimes contain metadata alone. Only accept matches
  // belonging to this exact album and keep the provider's disc/track order.
  if (!tracks.size || tracks.size < album.trackCount) {
    const alt = await netease.api(`/api/album/${id}`).catch(() => null);
    append(alt?.songs?.length ? alt.songs : alt?.album?.songs || []);
  }
  if ((!tracks.size || tracks.size < album.trackCount) && album.name) {
    const keyword = [album.name, album.artists[0]?.name].filter(Boolean).join(" ");
    const matches = [];
    for (let offset = 0; offset < 600; offset += 60) {
      const page = await netease.api("/api/cloudsearch/pc", {
        s: keyword, type: 1, offset, limit: 60, total: true,
      }).catch(() => null);
      const rows = page?.result?.songs || [];
      matches.push(...rows.filter(row => String((row.al || row.album)?.id) === id));
      if (rows.length < 60 || offset + 60 >= page.result.songCount || matches.length >= album.trackCount) break;
    }
    append(matches.sort((a, b) => Number(a.cd || 1) - Number(b.cd || 1) || Number(a.no) - Number(b.no)));
  }
  if (!tracks.size && album.trackCount) throw new Error("网易云未返回专辑曲目，请稍后重试");
  if (tracks.size < album.trackCount) album.description = `网易云仅返回 ${tracks.size} / ${album.trackCount} 首歌曲`;
  return { album, tracks: [...tracks.values()] };
}

export async function cloudArtist(id, options) {
  const { trackOffset = 0, albumOffset = 0, detailRevision } = options;
  const trackLimit = Math.min(100, options.trackLimit || 100);
  const albumLimit = Math.min(50, options.albumLimit || 50);
  const [profile, songs, records] = await Promise.all([
    netease.api(`/api/v1/artist/${id}`),
    netease.api("/api/v1/artist/songs", {
      id, private_cloud: "true", work_type: 1, order: "hot", offset: trackOffset, limit: trackLimit,
    }),
    netease.api(`/api/artist/albums/${id}`, { limit: albumLimit, offset: albumOffset, total: true }),
  ]);
  const artist = artistFromData(profile.artist);
  if (!artist || !Array.isArray(songs.songs) || !Array.isArray(records.hotAlbums)) {
    throw new Error("网易云歌手作品加载失败");
  }
  artist.following = Boolean(profile.artist.followed ?? profile.followed);
  artist.description = profile.artist.briefDesc || "";
  const tracks = songs.songs.map(trackFromSong).filter(Boolean);
  const albums = records.hotAlbums.map(albumFromData).filter(Boolean);
  const total = (offset, rows, more, reported) => {
    const end = offset + rows.length;
    if (more === false) return end;
    return Math.max(end, Number(reported) || 0);
  };
  const trackTotal = total(trackOffset, tracks, songs.more, songs.total ?? profile.artist.musicSize);
  const albumTotal = total(albumOffset, albums, records.more, records.artist?.albumSize ?? profile.artist.albumSize);
  const revision = `netease:${id}:${trackTotal}:${albumTotal}`;
  if (detailRevision && revision !== detailRevision) throw new Error("歌手作品列表已变化，请刷新");
  return {
    artist, tracks, albums, related: [], detailPaging: true, detailRevision: revision,
    trackTotal, trackMore: trackOffset + tracks.length < trackTotal,
    albumTotal, albumMore: albumOffset + albums.length < albumTotal,
  };
}
