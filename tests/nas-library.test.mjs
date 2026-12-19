import assert from "node:assert/strict";
import { test } from "node:test";

test("webMusic NAS host: shared UI with local and online results, isolated playback and denial", async t => {
  const fetchBackup = globalThis.fetch;
  const hostBackup = globalThis.host;
  t.after(() => { globalThis.fetch = fetchBackup; globalThis.host = hostBackup; });
  const album = { id: "local-album:nas:album", name: "测试专辑", trackCount: 32 };
  const artist = { id: "local-artist:nas:artist", name: "测试歌手" };
  const rows = Array.from({ length: 32 }, (_, n) => ({
    id: `local:nas:${n}`, name: `测试歌曲 ${n}`, album, artists: [artist], duration: 200000,
  }));
  const remote = Array.from({ length: 70 }, (_, n) => ({ id: n + 100, name: `网络歌曲${n}`, dt: 240000 }));
  const started = [];
  const remoteOffsets = [];
  let granted = true;
  let invalidations = 0;
  globalThis.host = {
    localLibrary: {
      available: async () => granted,
      page: async ({ kind, offset, limit, query }) => {
        assert.ok(granted);
        const values = { tracks: rows, albums: [album], artists: [artist] }[kind];
        const list = values.filter((value) => !query || value.name.includes(query));
        return { [kind]: list.slice(offset, offset + limit), total: list.length, more: offset + limit < list.length };
      },
      album: async id => ({ album: { ...album, id }, tracks: rows }),
      artist: async id => ({ artist: { ...artist, id }, tracks: rows, albums: [album], related: [] }),
      stream: async id => ({ url: `webmusic-local:${id}`, type: "flac", quality: "lossless" }),
    },
    spawn: (...args) => { started.push(args); throw new Error("Python may not run on NAS"); },
    crypto: { md5: () => "hash", aesEcbEncrypt: (_, text) => text },
    storage: { get: () => "", set: () => {} },
    cache: { invalidate: () => { invalidations++; } },
  };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://interfacepc.music.163.com/eapi/cloudsearch/pc");
    const data = JSON.parse(new URLSearchParams(options.body).get("params").split("-36cd479b6b5-")[1]);
    remoteOffsets.push(data.offset);
    return new Response(JSON.stringify({
      code: 200, result: { songs: remote.slice(data.offset, data.offset + data.limit), songCount: remote.length },
    }));
  };

  const plugin = await import("../index.js");
  const list = await plugin.library();
  assert.equal(list.tracks.length, rows.length);
  assert.equal((await plugin.library({ kind: "albums" })).albums[0].id, album.id);
  assert.equal((await plugin.library({ kind: "artists" })).artists[0].id, artist.id);
  assert.deepEqual((await plugin.album({ id: album.id })).tracks, rows);
  assert.deepEqual((await plugin.artist({ id: artist.id })).tracks, rows);

  const first = await plugin.search({ query: "测试歌曲" });
  assert.deepEqual(first.tracks, rows.slice(0, 30));
  const second = await plugin.search({ query: "测试歌曲", offset: first.tracks.length });
  assert.deepEqual(second.tracks.slice(0, 2), rows.slice(30));
  assert.equal(second.tracks.length, 30);
  const third = await plugin.search({ query: "测试歌曲", offset: first.tracks.length + second.tracks.length });
  assert.equal(third.tracks[0].id, "128");
  assert.deepEqual(remoteOffsets, [0, 0, 28]);
  assert.equal((await plugin.stream({ id: rows[0].id })).url, "webmusic-local:local:nas:0");
  assert.match((await plugin.menuAction({ id: "rescan" })).toast, /已刷新/);
  assert.equal(invalidations, 1);
  granted = false;
  assert.deepEqual((await plugin.library()).tracks, []);
  await assert.rejects(plugin.stream({ id: rows[0].id }), /读取 NAS 本地曲库/);
  assert.deepEqual(started, []);
});

test("NAS continuation respects one bounded request and refuses older or changed hosts", async t => {
  const previous = globalThis.host;
  t.after(() => { globalThis.host = previous; });
  const id = "local-artist:nas:large";
  const rows = Array.from({length:513}, (_, i) => ({id:`local:nas:${i}`}));
  const discs = Array.from({length:213}, (_, i) => ({id:`local-album:nas:${i}`}));
  const requests = [];
  let revision = "rev-a", granted = true, old = false, exact = false, malformed = false;
  globalThis.host = {localLibrary:{
    available:() => granted,
    artist:async (requested, options) => {
      assert.equal(requested,id);
      requests.push(options);
      const {trackOffset=0,trackLimit=500,albumOffset=0,albumLimit=200} = old ? {} : (options || {});
      const counts = old ? {} : {
        trackTotal:exact?500:rows.length, trackMore:!exact && trackOffset+trackLimit<rows.length,
        albumTotal:exact?200:discs.length, albumMore:!exact && albumOffset+albumLimit<discs.length,
        detailRevision: malformed ? "x".repeat(129) : revision,
      };
      return {artist:{id,name:"NAS artist",description:"已有介绍"},
        tracks:rows.slice(trackOffset,trackOffset+trackLimit),
        albums:discs.slice(albumOffset,albumOffset+albumLimit), detailPaging:true, ...counts};
    },
  }};
  const plugin = await import("../index.js");
  const first = await plugin.artist({id,trackLimit:500,albumLimit:200});
  assert.equal(first.detailRevision,"rev-a");
  assert.equal(first.detailPaging,true);
  assert.equal(first.artist.description,"已有介绍");
  const window = {detailRevision:first.detailRevision,trackOffset:500,trackLimit:100,albumOffset:200,albumLimit:50};
  const next = await plugin.artist({id,...window});
  assert.equal(next.tracks.length,13);
  assert.equal(next.albums.length,13);
  assert.equal(next.trackMore,false);
  assert.equal(next.albumMore,false);
  assert.equal(next.detailPaging,true);
  assert.deepEqual(requests,[{trackLimit:500,albumLimit:200},window]);
  assert.match((await plugin.artist({id})).artist.description,/首批加载 500 \/ 513/);
  assert.equal(requests[2], undefined);
  revision = "rev-b";
  await assert.rejects(plugin.artist({id,...window}),/local-detail-stale/);
  old = true;
  await assert.rejects(plugin.artist({id,...window}),/local-detail-stale/);
  const legacy = await plugin.artist({id,trackLimit:500});
  assert.match(legacy.artist.description,/200 张专辑；旧版宿主未提供完整数量/);
  assert.equal(legacy.detailPaging,undefined);
  old = false;
  exact = true;
  assert.equal((await plugin.artist({id})).artist.description, "已有介绍");
  malformed = true;
  assert.equal((await plugin.artist({id,trackLimit:500})).detailPaging,undefined);
  assert.equal(requests.length,8);
  granted = false;
  await assert.rejects(plugin.artist({id,...window}),/读取 NAS 本地曲库/);
  assert.equal(requests.length,8);
});
