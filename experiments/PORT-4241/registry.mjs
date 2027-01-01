// Loopback-only, read-only npm registry over a directory of tarballs. It also
// serves GitHub-style release assets under /release/ so arms share one network.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { readTarGz } from "./tar.mjs";

export async function startRegistry({ packages, releaseDir }) {
  const byName = new Map();
  const tarballs = new Map();
  const log = [];
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split("?")[0]);
    const send = (body, type = "application/octet-stream") => {
      log.push({ url, bytes: body.length });
      res.writeHead(200, { "content-type": type, "content-length": body.length });
      res.end(body);
    };
    const release = releaseDir && path.join(releaseDir, path.posix.basename(url));
    if (url.startsWith("/-/tarball/") && tarballs.has(path.posix.basename(url))) {
      return send(tarballs.get(path.posix.basename(url)));
    }
    if (url.startsWith("/release/") && release && fs.existsSync(release)) {
      return send(fs.readFileSync(release));
    }
    const doc = byName.get(url.slice(1));
    if (doc) return send(Buffer.from(JSON.stringify(doc)), "application/json");
    log.push({ url, bytes: 0, missing: true });
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":"not found"}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const file of fs.readdirSync(packages).filter((name) => name.endsWith(".tgz"))) {
    const data = fs.readFileSync(path.join(packages, file));
    const manifest = JSON.parse(readTarGz(data).get("package/package.json"));
    tarballs.set(file, data);
    byName.set(manifest.name, {
      name: manifest.name,
      "dist-tags": { latest: manifest.version },
      time: { [manifest.version]: "2026-01-01T00:00:00.000Z" },
      versions: {
        [manifest.version]: {
          ...manifest,
          dist: {
            tarball: `${origin}/-/tarball/${file}`,
            integrity: `sha512-${crypto.createHash("sha512").update(data).digest("base64")}`,
            shasum: crypto.createHash("sha1").update(data).digest("hex"),
          },
        },
      },
    });
  }
  return {
    origin,
    log,
    tarballs,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
