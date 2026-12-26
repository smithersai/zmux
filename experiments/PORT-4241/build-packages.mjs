#!/usr/bin/env node
// Turn a directory of zmux release assets into npm tarballs. Never publishes.
//   node build-packages.mjs --release DIR --out DIR [--arm native|node|original]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { parseSha256Sums } from "../../sdk/cli-npm/lib/launcher.mjs";
import { readTarGz, writeTarGz } from "./tar.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM = path.resolve(HERE, "../../sdk/cli-npm");
const BINARIES = ["zmux", "zmuxd", "zmux-connect"];
export const TARGETS = {
  "linux-x64": { os: "linux", cpu: "x64" },
  "linux-arm64": { os: "linux", cpu: "arm64" },
  "macos-arm64": { os: "darwin", cpu: "arm64" },
  "macos-x64": { os: "darwin", cpu: "x64" },
};

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Name the platform an executable was really built for, from its header. */
export function executableTarget(bin) {
  if (bin.length < 20) return "unknown";
  if (bin.readUInt32BE(0) === 0x7f454c46) {
    return { 62: "linux-x64", 183: "linux-arm64" }[bin.readUInt16LE(18)] ?? "unknown";
  }
  if (bin.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: "macos-x64", 0x0100000c: "macos-arm64" }[bin.readUInt32LE(4)] ?? "unknown";
  }
  return "unknown";
}

function writePackage(outDir, manifest, files) {
  const name = `${manifest.name.replace("@", "").replace("/", "-")}-${manifest.version}.tgz`;
  const entries = [{ name: "package/package.json", data: json(manifest) }];
  for (const [file, data, mode] of files) entries.push({ name: `package/${file}`, data, mode });
  fs.writeFileSync(path.join(outDir, name), writeTarGz(entries));
  return name;
}

function platformPackage(outDir, releaseDir, sums, target, base) {
  const asset = `zmux-${target}.tar.gz`;
  const archive = fs.readFileSync(path.join(releaseDir, asset));
  const digest = crypto.createHash("sha256").update(archive).digest("hex");
  if (sums.get(asset) !== digest) throw new Error(`SHA-256 mismatch for ${asset}`);
  const contents = readTarGz(archive);
  const files = [];
  for (const name of BINARIES) {
    const data = contents.get(name);
    if (!data) throw new Error(`${asset} does not contain ${name}`);
    if (executableTarget(data) !== target) throw new Error(`${asset}: ${name} is not a ${target} executable`);
    files.push([`v${base.version}/${name}`, data, 0o755]);
  }
  if (!contents.has("LICENSE")) throw new Error(`${asset} does not contain LICENSE`);
  // Keep LICENSE last: the entry point treats it as the end-of-package marker.
  files.push(["LICENSE", contents.get("LICENSE")]);
  return writePackage(outDir, {
    name: `${base.name}-${target}`,
    version: base.version,
    description: `Native zmux binaries for ${target}`,
    license: base.license,
    repository: base.repository,
    os: [TARGETS[target].os],
    cpu: [TARGETS[target].cpu],
    preferUnplugged: true,
  }, files);
}

/** Build one arm and return the tarball names written to outDir. */
export function buildPackages({ releaseDir, outDir, arm = "native" }) {
  fs.mkdirSync(outDir, { recursive: true });
  const read = (file) => fs.readFileSync(path.join(UPSTREAM, file));
  const base = JSON.parse(read("package.json"));
  const { scripts: _scripts, ...published } = base;
  const launcher = ["lib/launcher.mjs", read("lib/launcher.mjs")];
  if (arm === "original") {
    return [writePackage(outDir, published, [["bin/zmux.mjs", read("bin/zmux.mjs"), 0o755], launcher])];
  }
  const local = (file) => fs.readFileSync(path.join(HERE, "src", file), "utf8");
  const entry = {
    native: ["bin/zmux.mjs", local("zmux.mjs").replaceAll("@VERSION@", base.version), 0o755],
    node: ["bin/zmux.mjs", local("zmux-node.mjs"), 0o755],
  }[arm];
  if (!entry) throw new Error(`unknown arm: ${arm}`);
  const sums = parseSha256Sums(fs.readFileSync(path.join(releaseDir, "SHA256SUMS"), "utf8"));
  const targets = Object.keys(TARGETS);
  const names = targets.map((target) => platformPackage(outDir, releaseDir, sums, target, base));
  names.push(writePackage(outDir, {
    ...published,
    optionalDependencies: Object.fromEntries(targets.map((t) => [`${base.name}-${t}`, base.version])),
  }, [entry, launcher, ["lib/fallback.mjs", local("fallback.mjs")]]));
  return names;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { release: { type: "string" }, out: { type: "string" }, arm: { type: "string" } },
  });
  if (!values.release || !values.out) {
    console.error("usage: build-packages.mjs --release DIR --out DIR [--arm native|node|original]");
    process.exit(2);
  }
  for (const name of buildPackages({ releaseDir: values.release, outDir: values.out, arm: values.arm })) {
    const file = path.join(values.out, name);
    console.log(`${fs.statSync(file).size}\t${file}`);
  }
}
