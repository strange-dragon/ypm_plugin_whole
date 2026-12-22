import assert from "node:assert/strict";
import { test } from "node:test";
import * as plugin from "../index.js";

test("cloud hearts, paged created/saved playlists and account changes", async t => {
  const previous = { host: globalThis.host, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, previous));
  const storage = new Map();
  const events = [];
  globalThis.host = {
    storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v), remove: k => storage.delete(k) },
    crypto: { md5: () => "test", aesEcbEncrypt: (_, text) => text },
    cache: { invalidate: paths => events.push(paths) },
  };
  const login = id => {
    storage.set("neteaseCookie", "test=1");
    storage.set("neteaseAccount", { id });
  };
  const calls = [];
  let failLists = true;
  const song = id => ({ id, name: "song" + id });
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(new URLSearchParams(options.body).get("params").split("-36cd479b6b5-")[1]);
    calls.push([path, body]);
    const ok = data => Response.json({ code: 200, ...data });
    if (path === "/eapi/song/like/get") return ok({ ids: body.uid === "7" ? [42, 90] : [5] });
    if (path === "/eapi/radio/like") return ok({ code: body.trackId === 90 ? 403 : 200 });
    if (path === "/eapi/user/playlist") {
      if (failLists) { failLists = false; return ok({ code: 500 }); }
      if (!body.offset) return ok({ more: true, playlist: [{ id: 11, userId: 7, specialType: 5 }, { id: 12, creator: { userId: 7 } }] });
      return ok({ playlist: [{ id: 12, userId: 7 }, { id: 13, userId: 8, subscribed: true }] });
    }
    if (path === "/eapi/v6/playlist/detail") return ok({ playlist: {
      id: 13, subscribed: true, userId: 8, tracks: [song(1)],
      trackIds: Array.from({ length: 402 }, (_, i) => ({ id: i + 1 })),
    } });
    if (path === "/eapi/v3/song/detail") return ok({ songs: JSON.parse(body.c).map(x => song(+x.id)).reverse() });
    throw new Error(path);
  };

  await assert.rejects(plugin.like({ id: "42", on: true }));
  assert.deepEqual(await plugin.playlists(), []);
  await plugin.like({ id: "local:nas:1", on: true });
  assert.equal(calls.length, 0);
  login("7");
  assert.deepEqual(await plugin.isLiked({ ids: ["42", "1", "local:nas:1"] }), { 42: true, 1: false, "local:nas:1": true });
  await assert.rejects(plugin.playlists());
  const lists = await plugin.playlists();
  assert.deepEqual(lists.map(p => [p.id, p.mine, p.fixed, p.saved]), [
    ["11", true, true, false], ["12", true, false, false], ["13", false, false, true],
  ]);
  assert.deepEqual((await plugin.library({ kind: "playlists" })).playlists, lists);
  await plugin.like({ id: "42", on: false });
  await plugin.like({ id: "1", on: true });
  await assert.rejects(plugin.like({ id: "90", on: false }));
  assert.deepEqual(calls.filter(([p]) => p === "/eapi/radio/like").map(([, b]) => [b.trackId, b.like]), [[42, false], [1, true], [90, false]]);
  assert.deepEqual(await plugin.isLiked({ ids: [42, 1, 90] }), { 42: false, 1: true, 90: true });
  assert.deepEqual((await plugin.liked()).tracks.map(x => x.id), ["1", "90"]);
  assert.equal(events.length, 2);
  const detail = await plugin.playlist({ id: "13" });
  assert.equal(detail.saved, true);
  assert.deepEqual(detail.tracks.map(t => t.id), Array.from({ length: 402 }, (_, i) => String(i + 1)));
  await plugin.signOut();
  login("8");
  assert.deepEqual(await plugin.isLiked({ ids: ["42", "1", "5"] }), { 42: false, 1: false, 5: true });
});

test("subscriptions, mixed library, safe playlist edits and paged artist works", async t => {
  const prior = { host: globalThis.host, fetch: globalThis.fetch };
  t.after(() => Object.assign(globalThis, prior));
  const changes = [];
  const writes = [];
  globalThis.host = {
    storage: { get: k => ({ neteaseAccount: { id: "77" }, neteaseCookie: "test=1" })[k] },
    crypto: { md5: () => "test", aesEcbEncrypt: (_, text) => text },
    cache: { invalidate: paths => changes.push(paths) },
    localLibrary: {
      available: () => true,
      page: ({ kind, offset }) => ({ [kind]: offset ? [] : [{ id: "local" }], total: 1, more: false }),
    },
  };
  const songs = Array.from({ length: 103 }, (_, i) => ({ id: i + 1, name: "s" + i }));
  const records = songs.slice(0, 51);
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname.slice(5);
    const b = JSON.parse(new URLSearchParams(options.body).get("params").split("-36cd479b6b5-")[1]);
    const ok = data => Response.json({ code: 200, ...data });
    if (path === "/hotsearchlist/get") return ok({ data: [{ searchWord: " A ", content: "hint" }, { searchWord: "A" }] });
    if (path === "/v6/playlist/detail") return ok({ playlist: {
      id: b.id, userId: b.id === "2" ? 78 : 77, specialType: b.id === "3" ? 5 : 0,
      trackIds: songs.slice(0, 3), trackCount: 3,
    } });
    if (path === "/artist/sublist" || path === "/album/sublist") {
      return ok({ data: records.slice(b.offset, b.offset + b.limit), hasMore: false });
    }
    if (path === "/v1/album/4") return ok({ album: { id: 4, size: 103 }, songs });
    if (path === "/album/detail/dynamic") return ok({ isSub: true });
    if (path === "/v1/artist/4") return ok({ artist: { id: 4, followed: true, albumSize: 51 } });
    if (path === "/v1/artist/songs") return ok({ songs: songs.slice(b.offset, b.offset + b.limit), total: 103 });
    if (path === "/artist/albums/4") return ok({ hotAlbums: records.slice(b.offset, b.offset + b.limit) });
    writes.push([path, b]);
    return ok({ code: b.id === "99" ? 403 : 200 });
  };
  assert.deepEqual(await plugin.hotSearches(), [{ word: "A", hint: "hint" }]);
  for (const on of [true, false]) {
    await plugin.savePlaylist({ id: 2, on });
    await plugin.saveAlbum({ id: 4, on });
    await plugin.followArtist({ id: 4, on });
  }
  assert.deepEqual(writes.map(([p]) => p), ["/playlist/subscribe", "/album/sub", "/artist/sub",
    "/playlist/unsubscribe", "/album/unsub", "/artist/unsub"]);
  await assert.rejects(plugin.saveAlbum({ id: 99, on: true }));
  assert.equal(changes.length, 6);
  assert.equal((await plugin.library({ kind: "artists" })).artists[1].following, true);
  const library = await plugin.library({ kind: "albums" });
  assert.equal(library.albums[0].id, "local");
  assert.equal(library.albums[1].saved, true);
  const album = await plugin.album({ id: 4 });
  assert.equal(album.tracks.length, 103);
  assert.equal(album.album.saved, true);
  const first = await plugin.artist({ id: 4 });
  assert.equal(first.artist.following, true);
  assert.ok(first.trackMore && first.albumMore);
  const next = await plugin.artist({ id: 4, detailRevision: first.detailRevision, trackOffset: 100, albumOffset: 50 });
  assert.equal(next.tracks.length, 3);
  assert.equal(next.albums.length, 1);
  assert.ok(!next.trackMore && !next.albumMore);
  await assert.rejects(plugin.addToPlaylist({ id: 1, trackIds: ["local:x"] }));
  for (const id of [2, 3]) await assert.rejects(plugin.removeFromPlaylist({ id, trackIds: [1] }));
  const move = { id: 1, from: 0, to: 2 };
  await assert.rejects(plugin.movePlaylistTrack({ ...move, expected: [2, 1, 3] }));
  assert.equal(writes.length, 7);
  await plugin.addToPlaylist({ id: 1, trackIds: [5] });
  await plugin.removeFromPlaylist({ id: 1, trackIds: [5] });
  await plugin.movePlaylistTrack({ ...move, expected: [1, 2, 3] });
  assert.deepEqual(writes.slice(7).map(([, b]) => [b.op, JSON.parse(b.trackIds)]),
    [["add", ["5"]], ["del", ["5"]], ["update", ["2", "3", "1"]]]);
});
