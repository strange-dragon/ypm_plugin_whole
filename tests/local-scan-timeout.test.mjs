import assert from "node:assert/strict";
import { test } from "node:test";

test("framed progress renews the stall timer but not the total limit; last complete index survives", async t => {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const originalHost = globalThis.host;
  let time = 0, next = 0, resolveLine, killed = 0;
  const pending = new Map();
  const frames = [];
  globalThis.setTimeout = (fn, delay) => {
    const id = ++next;
    pending.set(id, { at: time + delay, fn });
    return id;
  };
  globalThis.clearTimeout = (id) => pending.delete(id);
  globalThis.host = { dir: ".", spawn: () => ({
    readLine: () => frames.length ? Promise.resolve(frames.shift()) : new Promise(resolve => { resolveLine = resolve; }),
    write() {},
    closeStdin() {},
    errorOutput: () => "",
    kill() { killed++; resolveLine?.(null); },
  }) };
  t.after(() => {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
    globalThis.host = originalHost;
  });
  const local = await import("../local.js");
  const row = { key: "a", path: "/music/a.mp3", album: "A", artists: ["A"] };
  const batch = () => JSON.stringify({ tracks: [{ ...row }] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const advance = async (ms) => {
    time += ms;
    for (const [id, timer] of [...pending]) if (timer.at <= time) {
      pending.delete(id);
      timer.fn();
    }
    await flush();
  };
  const push = async (line) => { resolveLine(line); await flush(); };
  const cold = local.scan();
  await advance(20000);
  await push(batch());
  await advance(20000);
  await push(JSON.stringify({ __done__: true, count: 1, folders: ["/music"] }));
  assert.equal((await cold).length, 1);
  assert.equal(killed, 0);
  assert.equal(pending.size, 0);

  const refresh = local.scan({ force: true });
  await advance(24000);
  assert.equal((await refresh)[0].key, "a");
  assert.equal(killed, 1);
  assert.match(local.status().error, /没有进展/);
  assert.equal(pending.size, 0);

  const slow = local.scan({ force: true });
  for (let i = 0; i < 14; i++) {
    await advance(20000);
    await push(batch());
  }
  await advance(20000);
  assert.equal((await slow).length, 1);
  assert.equal(killed, 2);
  assert.match(local.status().error, /总时限/);
  assert.equal(pending.size, 0);
});
