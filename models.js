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
  const album = song.album || {};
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
export function playlistFromData(raw) {
  if (!raw?.id) return null;
  const cover = raw.coverImgUrl || raw.picUrl || "";
  const tracks = Array.isArray(raw.tracks)
    ? raw.tracks.map(trackFromSong).filter(Boolean)
    : undefined;
  return {
    id: String(raw.id),
    name: String(raw.name || "未命名歌单"),
    ...(cover ? { imageUrl: String(cover) } : {}),
    ...(raw.description ? { description: String(raw.description).slice(0, 500) } : {}),
    ...(raw.creator?.nickname ? { owner: String(raw.creator.nickname) } : {}),
    ...(raw.trackCount != null ? { trackCount: Number(raw.trackCount) } : {}),
    ...(raw.playCount != null ? { plays: Number(raw.playCount) } : {}),
    ...(tracks ? { tracks } : {}),
  };
}
