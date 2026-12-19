import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "ypm-library-test-"));
const dir = fileURLToPath(new URL("..", import.meta.url));
const app = join(root, "config", "YesPlayMusic-go");
const oldApp = join(root, "data", "YesPlayMusic");
const dataDir = join(app, "plugin-data", "purewhite.unlock");
const music = join(root, "歌曲测试 #%");
const otherMusic = join(root, "第二音乐目录");
const legacyMusic = join(root, "应该不被读取");
mkdirSync(dataDir, { recursive: true });
for (const folder of [oldApp, music, otherMusic, legacyMusic]) mkdirSync(folder, { recursive: true });

const prefs = join(app, "prefs.json");
writeFileSync(prefs, JSON.stringify({ musicFolders: [music] }));
writeFileSync(join(oldApp, "prefs.json"), JSON.stringify({ musicFolders: [legacyMusic] }));

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64",
);
function taggedMp3(title, artist, album, picture = false, albumArtist = "") {
  const frames = Object.entries({ TIT2: title, TPE1: artist, TALB: album, ...(albumArtist ? { TPE2: albumArtist } : {}) }).map(([tag, value]) => {
    const text = Buffer.concat([Buffer.from([3]), Buffer.from(value, "utf8")]);
    const header = Buffer.alloc(10);
    header.write(tag);
    header.writeUInt32BE(text.length, 4);
    return Buffer.concat([header, text]);
  });
  if (picture) {
    const data = Buffer.concat([Buffer.from("\x00image/png\x00\x03\x00", "latin1"), png]);
    const header = Buffer.alloc(10);
    header.write("APIC");
    header.writeUInt32BE(data.length, 4);
    frames.push(Buffer.concat([header, data]));
  }
  const body = Buffer.concat(frames);
  const tag = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, (body.length >> 7) & 127, body.length & 127]);
  return Buffer.concat([tag, body, Buffer.alloc(300, 123)]);
}

function atom(name, content) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + content.length);
  head.write(name, 4, 4, "latin1");
  return Buffer.concat([head, content]);
}
function taggedM4a() {
  const tag = (name, text) => atom(name, atom("data", Buffer.concat([Buffer.alloc(8), Buffer.from(text)])));
  return Buffer.concat([
    atom("ftyp", Buffer.from("M4A ")),
    atom("mdat", Buffer.alloc(700 * 1024)),
    atom("moov", atom("udta", atom("meta", Buffer.concat([
      Buffer.alloc(4),
      atom("ilst", Buffer.concat([
        tag("©nam", "轨道"), tag("©alb", "尾部专辑"), tag("aART", "M4A 专辑艺人"),
        atom("covr", atom("data", Buffer.concat([Buffer.alloc(8), png]))),
      ]))
    ])))),
  ]);
}

function taggedFlac() {
  const num = (n, little = false) => {
    const b = Buffer.alloc(4);
    little ? b.writeUInt32LE(n) : b.writeUInt32BE(n);
    return b;
  };
  const block = (type, body) => Buffer.concat([
    Buffer.from([type]), num(body.length).subarray(1), body,
  ]);
  const tags = ["TITLE=无损曲目", "ARTIST=测试艺人", "ALBUM=FLAC 专辑", "ALBUMARTIST=FLAC 专辑艺人"].map(x => Buffer.from(x));
  const metadata = Buffer.concat([num(0, true), num(tags.length, true), ...tags.flatMap(x => [num(x.length, true), x])]);
  const picture = Buffer.concat([
    num(3), num(9), Buffer.from("image/png"), num(0),
    num(1), num(1), num(8), num(0), num(png.length), png,
  ]);
  return Buffer.concat([Buffer.from("fLaC"), block(0, Buffer.alloc(34)), block(4, metadata), block(134, picture)]);
}

const original = taggedMp3("晴天", "周杰伦", "叶惠美", true);
const file = join(music, "01 - 晴天 #%.mp3");
writeFileSync(file, original);
writeFileSync(join(music, "album-at-end.m4a"), taggedM4a());
writeFileSync(join(music, "embedded.flac"), taggedFlac());
writeFileSync(join(legacyMusic, "错误目录.mp3"), taggedMp3("错误目录", "未知", "旧专辑"));
writeFileSync(join(otherMusic, "不同曲目.mp3"), taggedMp3("不同曲目", "不同歌手", "新专辑"));
writeFileSync(join(otherMusic, "Folder.PNG"), png);
for (let n = 1; n <= 70; n++) writeFileSync(join(music, `test-${n}.mp3`), taggedMp3(`Test Track ${n}`, "Tester", "Fixtures"));

const collectionA = join(music, "collection-a");
const collectionB = join(music, "collection-b");
mkdirSync(join(collectionA, "Disc 2"), { recursive: true });
mkdirSync(collectionB);
writeFileSync(join(collectionA, "one.mp3"), taggedMp3("合辑第一首", "主唱甲", "同名专辑", true, "合辑甲"));
writeFileSync(join(collectionA, "Disc 2", "two.mp3"), taggedMp3("合辑第二首", "主唱乙", "同名专辑"));
writeFileSync(join(collectionB, "one.mp3"), taggedMp3("另一张专辑的曲目", "主唱甲", "同名专辑", false, "艺人乙"));
writeFileSync(join(collectionB, "untagged.mp3"), taggedMp3("没填专辑名", "主唱甲", ""));

const storage = new Map();
const children = new Set();
const counts = { scan: 0, serve: 0, invalidate: 0 };
let refuse = false;
const http = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  if (String(url).startsWith("https:")) throw new Error("simulated offline");
  return http(url, ...args);
};

globalThis.host = {
  dir,
  dataDir,
  storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
  crypto: {
    md5: x => createHash("md5").update(x).digest("hex"),
    aesEcbEncrypt: () => "fixture-not-a-real-request",
  },
  cache: { invalidate: () => { counts.invalidate++; } },
  spawn(command, args) {
    if (refuse) throw new Error("disabled in fixture");
    if (args[0].endsWith("scan.py")) counts.scan++;
    if (args[0].endsWith("serve.py")) counts.serve++;
    const child = spawn(command, args, {
      env: { ...process.env, HOME: root, XDG_DATA_HOME: join(root, "data"), PYTHONDONTWRITEBYTECODE: "1" },
    });
    children.add(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exit = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => { children.delete(child); resolve(code); });
    });
    exit.catch(() => {});
    child.stdin.on("error", () => {});
    return {
      readLine: async () => (await lines.next()).value ?? null,
      write: text => child.stdin.write(text),
      closeStdin: () => child.stdin.end(),
      kill: () => child.kill(),
      wait: () => exit,
      errorOutput: () => stderr,
    };
  },
};

test("desktop plugin entry: cold search, shared scan, tracks/albums, Range, rescan and error recovery", async t => {
  t.after(() => {
    for (const child of children) child.kill();
    rmSync(root, { recursive: true, force: true });
    globalThis.fetch = http;
  });
  const plugin = await import("../index.js");
  const local = await import("../local.js");
  const [found, result, grouped] = await Promise.all([
    plugin.search({ query: "晴天" }),
    plugin.library({ kind: "tracks" }),
    plugin.library({ kind: "albums" }),
  ]);
  assert.equal(counts.scan, 1);
  assert.equal(result.tracks.length, 77);
  assert.equal(found.tracks.length, 1);
  const track = found.tracks[0];
  assert.equal(track.name, "晴天");
  assert.equal(track.artists[0].name, "周杰伦");
  assert.equal(track.album.name, "叶惠美");
  assert.equal(new URL(track.album.imageUrl).hostname, "127.0.0.1");
  assert.ok(!track.album.imageUrl.includes(music));
  const embeddedImage = await fetch(track.album.imageUrl);
  assert.equal(embeddedImage.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await embeddedImage.arrayBuffer()), png);
  const unauth = new URL(track.album.imageUrl);
  unauth.searchParams.delete("token");
  assert.equal((await fetch(unauth)).status, 403);
  const missing = result.tracks.find(row => row.name === "Test Track 1");
  assert.equal(missing.album.imageUrl, undefined);
  assert.ok(!result.tracks.some(row => row.name === "错误目录"));
  const album = grouped.albums.find(x => x.name === "叶惠美");
  assert.equal(album.id, track.album.id);
  assert.equal(album.trackCount, 1);
  assert.equal(album.imageUrl, track.album.imageUrl);
  const m4a = grouped.albums.find(item => item.name === "尾部专辑");
  assert.equal(m4a.trackCount, 1);
  assert.equal(m4a.artists[0].name, "M4A 专辑艺人");
  assert.deepEqual(Buffer.from(await (await fetch(m4a.imageUrl)).arrayBuffer()), png);
  const flac = grouped.albums.find(item => item.name === "FLAC 专辑");
  assert.equal(flac.trackCount, 1);
  assert.equal(flac.artists[0].name, "FLAC 专辑艺人");
  assert.deepEqual(Buffer.from(await (await fetch(flac.imageUrl)).arrayBuffer()), png);
  const searchAlbum = await plugin.search({ query: "叶惠", kind: "albums" });
  assert.equal(searchAlbum.albums[0].id, album.id);
  const detail = await plugin.album({ id: album.id });
  assert.equal(detail.tracks[0].id, track.id);
  assert.equal((await plugin.album({ id: "local-album:叶惠美" })).tracks[0].id, track.id);
  assert.equal((await plugin.album({ id: "local-album:同名专辑" })).tracks.length, 0);
  assert.equal((await plugin.album({ id: "local-album:未知专辑" })).tracks.length, 0);
  const namesakes = grouped.albums.filter(x => x.name === "同名专辑");
  assert.equal(namesakes.length, 2);
  const first = namesakes.find(x => x.artists[0].name === "合辑甲");
  const second = namesakes.find(x => x.artists[0].name === "艺人乙");
  assert.notEqual(first.id, second.id);
  assert.deepEqual((await plugin.album({ id: first.id })).tracks.map(x => x.name).sort(), ["合辑第一首", "合辑第二首"]);
  assert.deepEqual((await plugin.album({ id: second.id })).tracks.map(x => x.name), ["另一张专辑的曲目"]);
  assert.equal(second.imageUrl, "");
  assert.equal(result.tracks.find(x => x.name === "另一张专辑的曲目").album.imageUrl, undefined);
  assert.ok(first.imageUrl);
  const stream = await plugin.stream({ id: track.id });
  const response = await fetch(stream.url, { headers: { Range: "bytes=0-7" } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), original.subarray(0, 8));
  assert.equal(counts.serve, 1);
  const noAudio = new URL(stream.url);
  noAudio.searchParams.set("token", new URL(track.album.imageUrl).searchParams.get("token"));
  assert.equal((await fetch(noAudio)).status, 403);
  const wrongCoverScope = new URL(track.album.imageUrl);
  wrongCoverScope.searchParams.set("token", new URL(stream.url).searchParams.get("token"));
  assert.equal((await fetch(wrongCoverScope)).status, 403);

  // Failure must keep the previous track results, expose the error, and not mark the scan cached.
  refuse = true;
  assert.match((await plugin.menuAction({ id: "rescan" })).toast, /无法启动 Python 3/);
  assert.equal(local.cachedTracks().length, 77);
  refuse = false;
  writeFileSync(prefs, "{not-json");
  assert.match((await plugin.menuAction({ id: "rescan" })).toast, /扫描失败/);
  assert.equal(local.cachedTracks().length, 77);
  writeFileSync(prefs, JSON.stringify({ musicFolders: [otherMusic] }));
  assert.match((await plugin.menuAction({ id: "rescan" })).toast, /共 1 首/);
  assert.equal(counts.invalidate, 1);
  const after = await plugin.library({ kind: "tracks" });
  assert.equal(after.tracks[0].name, "不同曲目");
  assert.deepEqual(Buffer.from(await (await fetch(after.tracks[0].album.imageUrl)).arrayBuffer()), png);
  const nextStream = await plugin.stream({ id: after.tracks[0].id });
  assert.equal(counts.serve, 2);
  assert.equal((await fetch(nextStream.url, { method: "HEAD" })).status, 200);

  // An explicitly emptied musicFolders does not read the old Flutter data.
  writeFileSync(prefs, JSON.stringify({ musicFolders: [] }));
  assert.match((await plugin.menuAction({ id: "rescan" })).toast, /没有可用的音乐文件夹/);
  assert.deepEqual((await plugin.library({ kind: "tracks" })).tracks, []);
});
