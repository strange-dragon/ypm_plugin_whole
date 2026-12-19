import assert from "node:assert/strict";
import { test } from "node:test";

test("desktop paging binds an exact index without rescanning", async t => {
  const previous = globalThis.host;
  t.after(() => { globalThis.host = previous; });
  const rows = Array.from({length:751}, (_, i) => ({
    key: String(i), path: `/music/${i}.mp3`, name: `Track ${i}`,
    artists: ["A"], albumArtist: "A", album: i < 541 ? "Main" : `Disc ${i}`,
  }));
  let current = rows, scans = 0, fail = false;
  globalThis.host = {
    dir: ".", cache: {invalidate() {}},
    spawn(_, args) {
      assert.ok(args[0].endsWith("scan.py"));
      scans++;
      if (fail) throw new Error("synthetic scan failure");
      const got = [
        JSON.stringify({tracks:current}),
        JSON.stringify({__done__:true, count:current.length, folders:["/music"]}),
      ];
      return {readLine:async () => got.shift(), write(){}, closeStdin(){}};
    },
  };
  const plugin = await import("../index.js");
  const first = await plugin.album({id:"local-album:Main", trackLimit:500});
  const detailRevision = first.detailRevision;
  assert.equal(first.tracks.length, 500);
  assert.equal(first.trackTotal, 541);
  assert.equal(first.trackMore, true);
  assert.equal(first.detailPaging, true);
  assert.match(detailRevision, /^desktop-/);
  const window = {id:first.album.id, detailRevision, trackOffset:500, trackLimit:80};
  const next = await plugin.album(window);
  assert.equal(next.tracks.length, 41);
  assert.equal(next.tracks[0].id, "local:500");
  assert.equal(next.trackMore, false);
  assert.equal(next.detailPaging, true);
  const id = "local-artist:A";
  const person = await plugin.artist({id, trackLimit:100, albumLimit:200});
  assert.equal(person.trackTotal, 751);
  assert.equal(person.albumTotal, 211);
  assert.equal(person.detailRevision, detailRevision);
  const more = await plugin.artist({id, detailRevision, trackOffset:100, trackLimit:100, albumOffset:200, albumLimit:50});
  assert.equal(more.tracks[0].id, "local:100");
  assert.equal(more.albums.length, 11);
  assert.ok(more.albums.every(a => !person.albums.some(b => a.id === b.id)));
  assert.equal(scans, 1);
  await assert.rejects(plugin.album({id:first.album.id, trackOffset:1}), /local-detail-stale/);
  await assert.rejects(plugin.artist({id, albumLimit:201}), /参数无效/);
  fail = true;
  await plugin.menuAction({id:"rescan"});
  assert.equal((await plugin.album(window)).detailRevision, detailRevision);
  fail = false;
  current = rows.slice(1);
  await plugin.menuAction({id:"rescan"});
  await assert.rejects(plugin.album(window), /local-detail-stale/);
  const legacy = await plugin.album({id:first.album.id});
  assert.notEqual(legacy.detailRevision, detailRevision);
  assert.equal(legacy.tracks.length, 540);
  assert.equal(legacy.tracks[0].id, "local:1");
  assert.equal(scans, 3);
});
