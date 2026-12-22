// 网易云 song -> 宿主 Track 的转换。
const artists = (list) => (Array.isArray(list) ? list : [])
  .filter(Boolean)
  .map((a) => ({ id: String(a.id || ""), name: String(a.name || "") }));

const coverOf = (album) => {
  const url = album?.picUrl || album?.blurPicUrl || "";
  return url ? String(url) : undefined;
};

export function trackFromSong(song) {
  if (!song?.id) return null;
  // 云搜索 / v3 详情用 al / ar / dt，旧接口用 album / artists / duration。
  const album = song.album || song.al || {};
  const pic = coverOf(album);
  return {
    id: String(song.id),
    name: String(song.name || ""),
    artists: artists(song.artists || song.ar),
    album: {
      id: String(album.id || ""),
      name: String(album.name || ""),
      ...(pic ? { imageUrl: pic } : {}),
    },
    duration: Number(song.duration || song.dt) || 0,
  };
}

// 网易云歌单 -> 宿主 Playlist。
export function playlistFromData(raw, uid = "") {
  if (!raw?.id) return null;
  const mine = typeof uid === "string" && !!uid && String(raw.userId ?? raw.creator?.userId) === uid;
  const cover = raw.coverImgUrl || raw.picUrl || "";
  const tracks = Array.isArray(raw.tracks)
    ? raw.tracks.map(trackFromSong).filter(Boolean)
    : undefined;
  return {
    id: String(raw.id),
    mine,
    fixed: mine && Number(raw.specialType) === 5,
    saved: !mine && raw.subscribed === true,
    name: String(raw.name || "未命名歌单"),
    ...(cover ? { imageUrl: String(cover) } : {}),
    ...(raw.description ? { description: String(raw.description).slice(0, 500) } : {}),
    ...(raw.creator?.nickname ? { owner: String(raw.creator.nickname) } : {}),
    ...(raw.trackCount != null ? { trackCount: Number(raw.trackCount) } : {}),
    ...(raw.playCount != null ? { plays: Number(raw.playCount) } : {}),
    ...(tracks ? { tracks } : {}),
  };
}

// 网易云专辑（搜索结果） -> 宿主 Album。
export function albumFromData(raw) {
  if (!raw?.id) return null;
  const cover = raw.picUrl || raw.blurPicUrl || raw.coverImgUrl || "";
  const list = Array.isArray(raw.artists) ? raw.artists : raw.artist ? [raw.artist] : [];
  const out = {
    id: String(raw.id),
    name: String(raw.name || ""),
    artists: artists(list),
  };
  if (cover) out.imageUrl = String(cover);
  const count = Number(raw.size ?? raw.trackCount ?? 0);
  if (count) out.trackCount = count;
  if (raw.publishTime) {
    const date = new Date(Number(raw.publishTime));
    if (!Number.isNaN(date.getTime())) out.released = date.toISOString().slice(0, 10);
  }
  return out;
}

// 网易云歌手（搜索结果） -> 宿主 Artist。
export function artistFromData(raw) {
  if (!raw?.id) return null;
  const pic = raw.picUrl || raw.img1v1Url || "";
  return {
    id: String(raw.id),
    name: String(raw.name || ""),
    ...(pic ? { imageUrl: String(pic) } : {}),
  };
}
