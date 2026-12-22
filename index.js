// YesPlayMusic 音源插件：本地音乐 + 网易云 + 多音源自动替换。
// 一个音乐源里同时提供本地曲库和在线曲库；本地文件走本机 HTTP 服务，在线歌走换源网关。
import * as netease from "./netease.js";
import * as local from "./local.js";
import * as catalog from "./catalog.js";
import * as auth from "./auth.js";
import { resolveStream } from "./gateway.js";
import { trackFromSong, playlistFromData, artistFromData, albumFromData } from "./models.js";

// ── 账号：网易云扫码登录 ──

export async function account() {
  return auth.account();
}

export async function signIn() {
  const result = await auth.signIn();
  session = null;
  return result;
}

export async function signOut() {
  session = null;
  return auth.signOut();
}

export async function profile() {
  return auth.profile();
}

// ── 音乐库：本地曲库 + 网易云红心歌曲 / 歌单 ──

const PAGE = 200;
const NAS_KINDS = ["tracks", "albums", "artists"];
const nas = () => host.localLibrary;
const available = async () => Boolean(await nas()?.available());
const empty = (kind) => ({ [kind]: [], total: 0, more: false });

async function nasPage(kind, offset, limit, query = "") {
  if (!await available()) return empty(kind);
  return nas().page({ kind, offset, limit, query });
}

function staleDetail() {
  return Object.assign(new Error("local-detail-stale: 本地曲库已更新，请刷新详情后重试。"), { code: "local-detail-stale" });
}

function detailOptions(kind, args) {
  const out = {};
  for (const field of (kind === "album" ? ["track"] : ["track", "album"])) {
    const max = field === "track" ? 500 : 200;
    for (const [key, min, hi] of [
      [field + "Offset", 0, Number.MAX_SAFE_INTEGER], [field + "Limit", 1, max],
    ]) {
      const value = args[key];
      if (value === undefined) continue;
      if (!Number.isSafeInteger(value) || value < min || value > hi) {
        throw new Error("本地曲库分页参数无效。");
      }
      out[key] = value;
    }
  }
  const revision = args.detailRevision;
  if (revision !== undefined) {
    if (typeof revision !== "string" || !revision || revision.length > 128) {
      throw new Error("本地曲库分页版本无效。");
    }
    out.detailRevision = revision;
  }
  if ((out.trackOffset || out.albumOffset) && !out.detailRevision) throw staleDetail();
  return out;
}

function desktopDetail(options) {
  // Called after the final await; do not combine a newer index with an older revision.
  const snapshot = local.detailSnapshot();
  if (options.detailRevision && options.detailRevision !== snapshot.detailRevision) throw staleDetail();
  return snapshot;
}

function detailWindow(rows, offset = 0, limit = rows.length) {
  // An offset past the entire collection must not undergo unsafe integer addition.
  return offset >= rows.length ? [] : rows.slice(offset, offset + limit);
}

// Older players have no continuation UI; put the warning in the existing visible introduction.
function withDetailNotice(kind, detail, legacyCeiling = false) {
  const entity = detail?.[kind];
  if (!entity) return detail;
  const notes = [];
  const qualifier = detail.detailPaging ? "首批加载" : "仅显示";
  const add = (items, total, more, limit, label) => {
    if (!Array.isArray(items)) return;
    if (Number.isSafeInteger(total) && total > items.length) {
      notes.push(`${qualifier} ${items.length} / ${total} ${label}`);
    } else if (more === true) {
      notes.push(`仅显示前 ${items.length} ${label}`);
    } else if (legacyCeiling && more !== false && items.length === limit && !Number.isSafeInteger(total)) {
      notes.push(`当前最多显示 ${limit} ${label}；旧版宿主未提供完整数量`);
    }
  };
  const total = detail.trackTotal ?? (kind === "album" && entity.trackCount > 0 ? entity.trackCount : undefined);
  add(detail.tracks, total, detail.trackMore, 500, "首歌曲");
  if (kind === "artist") add(detail.albums, detail.albumTotal, detail.albumMore, 200, "张专辑");
  if (!notes.length) return detail;
  return { ...detail, [kind]: { ...entity, description: [entity.description, ...notes].filter(Boolean).join("\n") } };
}

async function nasDetail(kind, id, options = {}) {
  if (!await available()) {
    throw Object.assign(new Error("请在 webMusic 插件设置中开启「读取 NAS 本地曲库」。"), { code: "setup" });
  }
  const paged = Object.keys(options).length > 0;
  const detail = paged ? await nas()[kind](id, options) : await nas()[kind](id);
  // An older host may ignore the extra object and return its first page.
  if (options.detailRevision && detail?.detailRevision !== options.detailRevision) throw staleDetail();
  if ((kind !== "album" && kind !== "artist") || !detail) return detail;
  // The plugin alone makes this capability promise. A host's revision or an
  // injected/raw marker is not sufficient for the player to show continuation.
  const { detailPaging: _ignored, ...response } = detail;
  const revision = response.detailRevision;
  const canPage = typeof revision === "string" && revision.length > 0 && revision.length <= 128 &&
    Number.isSafeInteger(response.trackTotal) && response.trackTotal >= 0 && typeof response.trackMore === "boolean" &&
    (kind === "album" || (Number.isSafeInteger(response.albumTotal) && response.albumTotal >= 0 &&
      typeof response.albumMore === "boolean"));
  if (options.detailRevision && !canPage) throw staleDetail();
  if (canPage) {
    const capable = { ...response, detailPaging: true };
    return paged ? capable : withDetailNotice(kind, capable);
  }
  return withDetailNotice(kind, response, true);
}
const NET_TTL = 30 * 1000;

// Keep these requests independent: a failed playlist fetch must not cache an
// empty list just because the heart request succeeded (or vice versa).
let session;
function currentSession() {
  const uid = auth.account()?.id;
  if (!uid) return null;
  if (session?.uid !== uid) session = { uid };
  return session;
}

async function cached(user, key, load) {
  let entry = user[key];
  if (!entry || Date.now() >= entry.until) {
    entry = { until: Infinity, promise: load() };
    user[key] = entry;
    try {
      await entry.promise;
      entry.until = Date.now() + NET_TTL;
    } catch (error) {
      if (user[key] === entry) delete user[key];
      throw error;
    }
  }
  const value = await entry.promise;
  if (currentSession() !== user) throw new Error("网易云账号已切换，请重试");
  return value;
}

function hearts(user) {
  return cached(user, "hearts", async () => new Set(await netease.likedIds(user.uid)));
}

export async function playlists() {
  const user = currentSession();
  if (!user) return [];
  return cached(user, "lists", async () => {
    const rows = await netease.userPlaylists(user.uid);
    return rows.map(row => {
      const playlist = playlistFromData(row, user.uid);
      if (playlist && !playlist.mine) playlist.saved = true;
      return playlist;
    }).filter(Boolean);
  });
}

async function netLibrary() {
  const user = currentSession();
  if (!user) return { likedIds: [] };
  const ids = await hearts(user).catch(() => []);
  return { likedIds: [...ids] };
}

async function orderedSongs(ids) {
  if (!ids.length) return [];
  const songs = await netease.songsByIds(ids);
  const rows = new Map(songs.map(trackFromSong).filter(Boolean).map(t => [t.id, t]));
  return ids.map(id => rows.get(String(id))).filter(Boolean);
}

export async function liked({ offset = 0 } = {}) {
  const user = currentSession();
  if (!user) return { tracks: [], more: false };
  const ids = [...await hearts(user)];
  const start = Math.max(0, Number(offset) || 0);
  const tracks = await orderedSongs(ids.slice(start, start + PAGE));
  return { tracks, more: start + PAGE < ids.length };
}

function localHearts() {
  const ids = host.storage.get("localHearts");
  return new Set(Array.isArray(ids) ? ids : []);
}

export async function isLiked({ ids = [] } = {}) {
  const user = currentSession();
  const remote = ids.some(id => !local.isLocalId(id));
  const cloud = user && remote ? await hearts(user) : new Set();
  const files = ids.some(local.isLocalId) ? localHearts() : new Set();
  return Object.fromEntries(ids.map(id => [String(id),
    (local.isLocalId(id) ? files : cloud).has(String(id))]));
}

export async function like({ id, on } = {}) {
  if (typeof on !== "boolean") throw new Error("红心状态无效");
  if (local.isLocalId(id)) {
    const files = localHearts();
    if (on) files.add(String(id));
    else files.delete(String(id));
    host.storage.set("localHearts", [...files]);
    return;
  }
  const user = currentSession();
  if (!user) throw Object.assign(new Error("请先登录网易云音乐"), { code: "signIn" });
  const song = netease.numericId(id);
  await netease.setLiked(song, on);
  if (currentSession() !== user) return;
  if (user.hearts) {
    const previous = await user.hearts.promise.catch(() => null);
    if (previous) {
      const next = new Set(previous);
      next.delete(song);
      user.hearts = {
        until: Date.now() + NET_TTL,
        promise: Promise.resolve(on ? new Set([song, ...next]) : next),
      };
    }
  }
  delete user.lists;
  host.cache?.invalidate(["home", "library/tracks", "library/playlists", "playlist"]);
}

function localAlbums(list) {
  const groups = new Map();
  for (const row of list) {
    const name = local.albumName(row);
    const id = local.albumId(row);
    if (!id) continue;
    const item = groups.get(id) || {
      id,
      name,
      artists: row.albumArtist ? [{ id: `local-artist:${row.albumArtist}`, name: row.albumArtist }] : [],
      imageUrl: local.coverUrl(row, true),
      trackCount: 0,
    };
    item.trackCount += 1;
    groups.set(id, item);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

function localArtists(list) {
  const groups = new Map();
  for (const row of list) {
    for (const name of row.artists || []) {
      if (!groups.has(name)) groups.set(name, { id: `local-artist:${name}`, name, imageUrl: "" });
    }
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"));
}

function signedIn() {
  const user = currentSession();
  if (!user) throw Object.assign(new Error("请先登录网易云音乐"), { code: "signIn" });
  return user;
}

function cloudId(value) {
  const id = String(value ?? "");
  if (!/^[1-9]\d*$/.test(id)) throw new Error("此操作仅支持网易云内容");
  return id;
}

function checkSession(user) {
  if (user !== currentSession()) throw new Error("网易云账号已切换，请重新打开页面");
}

export async function hotSearches() {
  const result = await netease.api("/api/hotsearchlist/get");
  const seen = new Set();
  const terms = [];
  for (const item of result.data || []) {
    const word = String(item?.searchWord || "").trim();
    if (!word || seen.has(word)) continue;
    seen.add(word);
    terms.push({ word, hint: String(item.content || "").trim() });
  }
  return terms;
}

async function changeSubscription(kind, id, on) {
  const user = signedIn();
  id = cloudId(id);
  if (typeof on !== "boolean") throw new Error("收藏状态无效");
  const verb = kind === "playlist" ? "subscribe" : "sub";
  const body = kind === "artist" ? { artistId: id, artistIds: `[${id}]` } : { id };
  await netease.api(`/api/${kind}/${on ? verb : "un" + verb}`, body);
  checkSession(user);
  if (kind === "playlist") delete user.lists;
  host.cache?.invalidate([`${kind}/${id}`, `library/${kind}s`]);
}

export async function saveAlbum({ id, on }) {
  return changeSubscription("album", id, on);
}

export async function followArtist({ id, on }) {
  return changeSubscription("artist", id, on);
}

export async function savePlaylist({ id, on }) {
  return changeSubscription("playlist", id, on);
}

async function subscriptions(kind, offset, limit) {
  const user = currentSession();
  if (!user) return { [kind]: [], more: false };
  const albums = kind === "albums";
  const result = await netease.api(albums ? "/api/album/sublist" : "/api/artist/sublist",
    { offset, limit, total: true });
  checkSession(user);
  if (!Array.isArray(result.data)) throw new Error("网易云收藏列表无效");
  const rows = result.data.map(item => {
    if (albums) {
      const album = albumFromData(item);
      return album && { ...album, saved: true };
    }
    const artist = artistFromData(item);
    return artist && { ...artist, following: true };
  }).filter(Boolean);
  const more = result.hasMore ?? result.more ??
    (result.count != null ? offset + rows.length < Number(result.count) : rows.length === limit);
  return { [kind]: rows, more: rows.length > 0 && !!more };
}

export async function savedAlbums({ offset = 0 } = {}) {
  return subscriptions("albums", offset, 100);
}

async function collectionPage(kind, start) {
  const size = 100;
  let page;
  if (nas()) {
    page = await nasPage(kind, start, size);
  } else {
    const list = await local.scanForDisplay();
    const rows = kind === "albums" ? localAlbums(list) : localArtists(list);
    page = { [kind]: rows.slice(start, start + size), total: rows.length, more: start + size < rows.length };
  }
  if (!currentSession() || page.more) return page;
  const localRows = page[kind] || [];
  if (localRows.length === size) return { [kind]: localRows, more: true };
  const offset = Math.max(0, start - page.total);
  try {
    const remote = await subscriptions(kind, offset, size - localRows.length);
    return { [kind]: [...localRows, ...remote[kind]], more: remote.more };
  } catch (error) {
    // Keep the local collection usable when the cloud is offline.
    if (!localRows.length) throw error;
    return { [kind]: localRows, more: false };
  }
}

async function editablePlaylist(id, user) {
  const result = await netease.api("/api/v6/playlist/detail", { id, n: 0, s: 0 });
  checkSession(user);
  const info = playlistFromData(result.playlist, user.uid);
  if (!info?.mine || info.fixed || info.id !== id) throw new Error("只能编辑自己创建的普通歌单");
  return result.playlist;
}

async function writeTracks(user, id, op, ids) {
  checkSession(user);
  await netease.api("/api/playlist/manipulate/tracks", {
    pid: id, op, trackIds: JSON.stringify(ids), ...(op === "update" ? {} : { imme: "true" }),
  });
  checkSession(user);
  delete user.lists;
  user.orders?.delete(id);
  host.cache?.invalidate(["library/playlists", `playlist/${id}`]);
}

async function editTracks({ id, trackIds }, op) {
  const user = signedIn();
  id = cloudId(id);
  if (!Array.isArray(trackIds) || !trackIds.length) throw new Error("请选择网易云歌曲");
  const ids = [...new Set(trackIds.map(cloudId))];
  await editablePlaylist(id, user);
  return writeTracks(user, id, op, ids);
}

export async function addToPlaylist(params) {
  return editTracks(params, "add");
}

export async function removeFromPlaylist(params) {
  return editTracks(params, "del");
}

export async function movePlaylistTrack({ id, from, to, expected }) {
  const user = signedIn();
  id = cloudId(id);
  const shown = expected ?? user.orders?.get(id);
  if (!Array.isArray(shown) || ![from, to].every(i => Number.isSafeInteger(i) && i >= 0 && i < shown.length)) {
    throw new Error("请刷新歌单后再排序");
  }
  if (from === to) return;
  const raw = await editablePlaylist(id, user);
  const ids = (raw.trackIds || []).map(t => cloudId(t.id));
  if (ids.length !== Number(raw.trackCount) || ids.length !== shown.length ||
      ids.some((key, i) => key !== String(shown[i])) || new Set(ids).size !== ids.length) {
    throw new Error("歌单已变化或曲目不完整，请刷新后再排序");
  }
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved);
  return writeTracks(user, id, "update", ids);
}

export async function library({ kind = "tracks", offset = 0 } = {}) {
  const start = Math.max(0, Number(offset) || 0);
  if (kind === "playlists") {
    const rows = await playlists();
    return { playlists: rows.slice(start, start + 100), more: start + 100 < rows.length };
  }
  if (kind === "albums" || kind === "artists") {
    return collectionPage(kind, start);
  }
  const page = nas()
    ? nasPage("tracks", start, PAGE)
    : local.scanForDisplay().then((list) => ({
        tracks: list.slice(start, start + PAGE).map(local.toTrack),
        total: list.length,
      }));
  const [{ tracks: localTracks, total: localCount }, net] = await Promise.all([page, netLibrary()]);
  // 歌曲：本地曲目在前，网易云红心歌曲在后。
  const total = localCount + net.likedIds.length;
  const tracks = [...localTracks];
  const need = PAGE - tracks.length;
  if (need > 0 && net.likedIds.length) {
    const likedStart = Math.max(0, start - localCount);
    const ids = net.likedIds.slice(likedStart, likedStart + need);
    if (ids.length) {
      tracks.push(...await orderedSongs(ids).catch(() => []));
    }
  }
  return { tracks, more: start + tracks.length < total };
}

// ── 首页：每日推荐(大卡) + 红心歌曲(大卡) / 新歌速递 / 排行榜 / 推荐歌单 ──

export async function home() {
  const [daily, news, top, lists, net] = await Promise.all([
    catalog.dailySongs(),
    catalog.newSongs(12),
    catalog.charts(4),
    catalog.playlists(18),
    netLibrary(),
  ]);

  // 红心歌曲（登录后）：取前 12 首放进第二张大卡。
  let liked = [];
  if (net.likedIds.length) {
    const ids = net.likedIds.slice(0, 12);
    liked = await orderedSongs(ids).catch(() => []);
  }

  const sections = [];
  const heroes = [];
  if (daily.length) {
    heroes.push({ title: "每日推荐", subtitle: "根据你的口味，今天 12 首", tracks: daily.slice(0, 12) });
  }
  if (liked.length) {
    heroes.push({ title: "红心歌曲", subtitle: `我喜欢的音乐 · 共 ${net.likedIds.length} 首`, tracks: liked });
  } else if (news.length) {
    heroes.push({ title: "新歌速递", subtitle: "最近上架的新歌", tracks: news });
  }

  if (heroes.length >= 2) {
    sections.push({ style: "modes", modes: heroes });
    // 第二张卡已被红心歌曲占用时，新歌速递仍以 3×4 网格显示在下方。
    if (liked.length && news.length) {
      sections.push({ title: "新歌速递", subtitle: "最近上架", style: "songs", tracks: news });
    }
  } else {
    if (daily.length) sections.push({ title: "每日推荐", subtitle: "每天更新", style: "songs", tracks: daily.slice(0, 12) });
    if (news.length) sections.push({ title: "新歌速递", subtitle: "最近上架", style: "songs", tracks: news });
  }

  if (top.length) {
    sections.push({ title: "排行榜", subtitle: "实时热门", style: "charts", playlists: top });
  }
  if (lists.length) {
    sections.push({ title: "推荐歌单", subtitle: "按口味精选", style: "grid", playlists: lists });
  }
  return { sections };
}

// ── 发现页：精选 / 心情 / 语言 / 曲风（两字统一 tab） ──

const BROWSE_TABS = [
  { title: "精选", page: "square" },
  { title: "心情", page: "mood" },
  { title: "语言", page: "lang" },
  { title: "曲风", page: "genre" },
];
const MORE_AT = 6; // 子分类超过这个数就收进「更多」分组面板

function activeTab(page) {
  const p = String(page || "");
  if (p.startsWith("mood")) return "mood";
  if (p.startsWith("lang")) return "lang";
  if (p.startsWith("genre")) return "genre";
  return "square";
}

export async function browse({ page } = {}) {
  const active = activeTab(page);
  const tabs = BROWSE_TABS.map((tab) => ({ ...tab, selected: tab.page === active }));

  if (active === "square") {
    const { playlists } = await catalog.playlistByCategory("全部", { limit: 30 });
    return {
      sections: [{ title: "精选歌单", subtitle: "热门精选", style: "grid", playlists }],
      tabs,
    };
  }

  const def = catalog.CATEGORIES[active];
  const sub = String(page).split(":")[1];
  const current = def.items.includes(sub) ? sub : def.default;
  const { playlists } = await catalog.playlistByCategory(current, { limit: 30 });

  const chip = (item) => ({ title: item, page: `${active}:${item}`, selected: item === current });
  let filters;
  if (def.items.length > MORE_AT) {
    // 常用几个平铺；当前选中项始终留在外面；其余收进「更多」面板。
    const head = def.items.slice(0, 4);
    if (!head.includes(current)) head.push(current);
    const more = def.items.map(chip);
    filters = [[
      ...head.map(chip),
      { title: `更多${def.title}`, groups: [{ title: `全部${def.title}`, options: more }] },
    ]];
  } else {
    filters = [def.items.map(chip)];
  }

  return {
    sections: [{ title: `${def.title} · ${current}`, subtitle: "精选歌单", style: "grid", playlists }],
    tabs,
    filters,
  };
}

// ── 详情页 ──

export async function playlist({ id } = {}) {
  const user = currentSession();
  const detail = await catalog.playlistDetail(cloudId(id), user?.uid);
  if (user) checkSession(user);
  if (!detail) throw Object.assign(new Error("歌单不存在"), { code: "unavailable" });
  if (user && detail.mine && !detail.fixed) {
    user.orders ??= new Map();
    if (user.orders.size >= 20) user.orders.delete(user.orders.keys().next().value);
    user.orders.set(String(id), detail.tracks.map(t => t.id));
  }
  return detail;
}

export async function album({ id, ...args } = {}) {
  // 本地专辑同时识别新版身份与无歧义的旧名称 ID。
  const prefix = "local-album:";
  if (String(id || "").startsWith(prefix)) {
    const options = detailOptions("album", args);
    if (nas()) return nasDetail("album", id, options);
    const name = String(id).slice(prefix.length);
    // Don't start a scan for a continuation; reuse the exact committed generation.
    if (!options.detailRevision) await local.scanForDisplay();
    const { rows: list, detailRevision } = desktopDetail(options);
    const rows = local.rowsForAlbum(list, String(id));
    const selected = detailWindow(rows, options.trackOffset, options.trackLimit);
    return {
      album: localAlbums(rows)[0] || { id: String(id), name, trackCount: 0 },
      tracks: selected.map(local.toTrack),
      trackTotal: rows.length,
      trackMore: rows.length > (options.trackOffset || 0) + selected.length,
      ...(detailRevision ? { detailRevision, detailPaging: true } : {}),
    };
  }
  return catalog.cloudAlbum(cloudId(id), Boolean(currentSession()));
}

export async function artist({ id, ...args } = {}) {
  const prefix = "local-artist:";
  if (String(id || "").startsWith(prefix)) {
    const options = detailOptions("artist", args);
    if (nas()) return nasDetail("artist", id, options);
    const name = String(id).slice(prefix.length);
    if (!options.detailRevision) await local.scanForDisplay();
    const { rows: list, detailRevision } = desktopDetail(options);
    const rows = list.filter((row) => (row.artists || []).includes(name));
    const albums = localAlbums(rows);
    const trackRows = detailWindow(rows, options.trackOffset, options.trackLimit ?? 500);
    const albumRows = detailWindow(albums, options.albumOffset, options.albumLimit ?? 200);
    const detail = {
      artist: { id: String(id), name },
      tracks: trackRows.map(local.toTrack),
      trackTotal: rows.length,
      trackMore: rows.length > (options.trackOffset || 0) + trackRows.length,
      albums: albumRows,
      albumTotal: albums.length,
      albumMore: albums.length > (options.albumOffset || 0) + albumRows.length,
      related: [],
      ...(detailRevision ? { detailRevision, detailPaging: true } : {}),
    };
    return Object.keys(options).length ? detail : withDetailNotice("artist", detail);
  }
  return catalog.cloudArtist(cloudId(id), detailOptions("artist", args));
}

// ── 搜索：本地匹配 + 网络结果合并 ──

export async function search({ query, kind = "tracks", offset = 0 } = {}) {
  const q = String(query || "").trim();
  const start = Math.max(0, Number(offset) || 0);
  if (!q) return { [kind]: [], more: false };
  if (!NAS_KINDS.includes(kind)) {
    return netease.search({ query: q, kind, offset: start });
  }

  const limit = 30;
  const needle = q.toLowerCase();
  const match = (text) => String(text || "").toLowerCase().includes(needle);
  // 首屏让远程查询和初次本地扫描并行。固定用包封结果，避免丢弃远程第一页时抛出未处理异常。
  const remoteAt = (offset, size) =>
    netease.search({ query: q, kind, offset, limit: size }).then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
  const firstRemote = start === 0 ? remoteAt(0, limit) : null;
  let items, localCount, localMore;
  if (nas()) {
    const page = await nasPage(kind, start, limit, q);
    items = page[kind] || [];
    localCount = page.total || 0;
    localMore = Boolean(page.more);
  } else {
    const list = await local.scanForDisplay();
    const all = kind === "albums"
      ? localAlbums(list).filter((item) => match(item.name))
      : kind === "artists"
        ? localArtists(list).filter((item) => match(item.name))
        : list.filter((row) => match([row.name, row.album, ...(row.artists || [])].join(" ")));
    const selected = all.slice(start, start + limit);
    items = kind === "tracks" ? selected.map(local.toTrack) : selected;
    localCount = all.length;
    localMore = start + selected.length < localCount;
  }
  // 宿主 offset 包含已经展示的本地条数；网易云只收自己的 offset。
  if (items.length === limit || localMore) return { [kind]: items, more: true };
  const remoteOffset = Math.max(0, start - localCount);
  const { result, error } = await (firstRemote || remoteAt(remoteOffset, limit - items.length));
  if (error) {
    if (!items.length) throw error;
    return { [kind]: items, more: false };
  }
  return {
    [kind]: [...items, ...(result[kind] || [])],
    more: Boolean(result.more),
    ...(result.total ? { total: localCount + result.total } : {}),
  };
}

export async function suggest({ query } = {}) {
  const q = String(query || "").trim();
  if (!q) return [];
  const out = [];
  const rows = nas() && q ? (await nasPage("tracks", 0, 20, q)).tracks : local.cachedTracks();
  for (const row of rows) {
    const name = String(row.name || "");
    if (name.toLowerCase().includes(q.toLowerCase()) && !out.includes(name)) out.push(name);
    if (out.length >= 4) break;
  }
  try {
    const data = await netease.api("/api/search/suggest/keyword", { s: q });
    for (const row of data?.result?.allMatch || []) {
      const word = String(row.keyword || "");
      if (word && !out.includes(word)) out.push(word);
      if (out.length >= 8) break;
    }
  } catch (_) {}
  return out;
}

export async function lyrics({ id } = {}) {
  if (local.isLocalId(id)) return { lrc: "" };
  return netease.lyrics(id);
}

// ── 播放：本地优先，本地没有或失败才走网络换源 ──

// 按歌名+歌手+时长在网络曲目里找本地同款，避免翻唱/伴奏冒充。
async function findLocalMatch(track) {
  if (!track?.name) return null;
  const list = nas()
    ? (await nasPage("tracks", 0, 30, track.name)).tracks.map((row) => ({
        key: row.id, name: row.name, artists: (row.artists || []).map((a) => a.name), duration: row.duration,
      }))
    : local.cachedTracks();
  if (!list.length) return null;
  const wantArtist = (track.artists || []).map((a) => a.name).filter(Boolean).join(" ");
  return local.pickLocalMatch(list, track.name, wantArtist, Number(track.duration) || 0);
}

const localStream = (id, quality) => nas() ? nasDetail("stream", id) : local.streamOf(id, quality);

export async function stream({ id, quality = "high" } = {}) {
  // 明确的本地曲目：直接播本地。
  if (local.isLocalId(id)) {
    try {
      return await localStream(id, quality);
    } catch (error) {
      console.warn(`[unlock] local stream failed: ${error?.message || error}`);
      // 本地播放失败（文件 moved / 服务未起），继续走网络兜底。
      if (String(id).startsWith("local:")) {
        // 本地 id 没有对应网络 id，无法换源；只能抛错。
        throw error;
      }
    }
  }

  // 网络曲目：先补元数据，再看本地有没有同款。
  const songId = netease.numericId(id);
  let track = null;
  try {
    const song = await netease.songById(songId);
    track = song ? trackFromSong(song) : null;
  } catch (error) {
    console.warn(`[unlock] song detail failed for ${songId}: ${error?.message || error}`);
  }
  if (!track) track = { id: songId, name: "", artists: [], album: {}, duration: 0 };

  const match = await findLocalMatch(track).catch(() => null);
  if (match) {
    try {
      const stream = await localStream(nas() ? match.key : `local:${match.key}`, quality);
      console.info(`[unlock] ${songId} -> local ${match.name}`);
      return stream;
    } catch (error) {
      console.warn(`[unlock] local match playback failed, fallback to network: ${error?.message || error}`);
    }
  }

  return resolveStream({ track, quality });
}

// ── 右键菜单 ──

export function trackMenu({ track } = {}) {
  const items = [];
  if (track?.id) items.push({ id: "copyId", title: "复制歌曲 ID" });
  if (local.isLocalId(track?.id)) items.push(nas()
    ? { id: "rescan", title: "刷新 NAS 曲库" }
    : { id: "rescan", title: "重新扫描本地曲库" });
  return local.isLocalId(track?.id) ? { items, hide: ["addToPlaylist"] } : items;
}

export async function menuAction({ id, track } = {}) {
  if (id === "copyId" && track?.id) return { copy: String(track.id) };
  if (id === "rescan") {
    if (nas()) {
      if (!await available()) return { toast: "请开启「读取 NAS 本地曲库」。" };
      host.cache?.invalidate();
      return { toast: "已刷新。需要扫描文件时，请使用 webMusic 的本地曲库扫描。" };
    }
    const tracks = await local.scan({ force: true });
    const error = local.status().error;
    if (!error) host.cache?.invalidate();
    return { toast: error || `本地曲库已重新扫描，共 ${tracks.length} 首歌曲` };
  }
  return {};
}
