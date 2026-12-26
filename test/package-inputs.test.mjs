import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = new URL("../", import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, root), "utf8");

test("Zig package inputs include every relative import in each subsystem", () => {
  const manifest = read("PACKAGE.ts");
  const groups = new Map();
  const imports = new Map();
  for (const [, name, list] of manifest.matchAll(/const (\w+Srcs) = \[([\s\S]*?)\] as const/g)) {
    const files = new Set();
    for (const [, file, spread] of list.matchAll(/"([^"]+\.zig)"|\.\.\.(\w+)/g)) {
      if (file) files.add(file);
      else {
        assert.ok(groups.has(spread), "missing source list " + spread);
        for (const dep of groups.get(spread)) files.add(dep);
      }
    }
    groups.set(name, files);
    for (const file of files) {
      if (!imports.has(file)) {
        const refs = read(file).matchAll(/@import\("([^"]+\.zig)"\)/g);
        imports.set(file, Array.from(refs, ([, dep]) => path.posix.join(path.posix.dirname(file), dep)));
      }
      for (const dep of imports.get(file)) {
        assert.ok(files.has(dep), name + " omits " + dep + " imported by " + file);
      }
    }
  }
  for (const area of ["sys", "pty", "connect", "cli"]) {
    const name = area + "Srcs";
    assert.ok(groups.get(name).has("src/log/format.zig"));
    for (const kind of ["unitTest", "benchTarget"]) {
      const line = manifest.split("\n").find((s) => s.includes(kind + '("' + (kind === "unitTest" ? "test-" : "") + area + '"'));
      assert.ok(line?.includes(name), kind + " must include " + name);
    }
  }
  for (const area of ["connectSrcs", "cliSrcs"]) {
    assert.ok(groups.get(area).has("src/server/socket_dir.zig"));
  }
});
