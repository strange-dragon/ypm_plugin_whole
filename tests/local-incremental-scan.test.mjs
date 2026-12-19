import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("framed helper reuses unchanged tracks and invalidates edits and adjacent covers", () => {
  execFileSync("python3", ["-c", String.raw`
import json, pathlib, subprocess, sys, tempfile
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    for i in range(75):
        (root / f"{i}.mp3").write_bytes(b"ID3" + bytes(4093))
    cache = {}
    def scan(force=False):
        args = [sys.executable, "helper/scan.py", "--framed", "--reuse", directory]
        with subprocess.Popen(args, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            output = []
            for line in proc.stdout:
                row = json.loads(line)
                if "cacheCheck" in row:
                    match = lambda key, sig: not force and cache.get(key) == sig
                    proc.stdin.write("".join("1" if match(*v) else "0" for v in row["cacheCheck"]) + "\n")
                elif row.get("__done__"):
                    assert row["count"] == 75
                    proc.stdin.close()
                    break
                else:
                    output.extend(row["tracks"])
                    proc.stdin.write("next\n")
                proc.stdin.flush()
            assert proc.wait() == 0 and len(output) == 75
            return output
    cache.update((x["key"], x["signature"]) for x in scan())
    assert all("reuse" in x for x in scan())
    assert all("reuse" not in x for x in scan(force=True))
    (root / "24.mp3").write_bytes(b"ID3" + bytes(4094))
    assert sum("reuse" not in x for x in scan()) == 1
    (root / "24.mp3").unlink()
    (root / "new.mp3").write_bytes(b"ID3" + bytes(4093))
    assert sum("reuse" not in x for x in scan()) == 1
    (root / "cover.jpg").write_bytes(bytes.fromhex("ffd8ff") + bytes(50))
    assert all("reuse" not in x for x in scan())
`], { cwd: fileURLToPath(new URL("../", import.meta.url)), timeout: 10000 });
});
