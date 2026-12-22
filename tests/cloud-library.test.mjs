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
