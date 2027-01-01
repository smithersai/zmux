/**
 * Demo wall: every live zmux pane on one connection.
 *   bun demo/serve.ts [--socket PATH] [--port 7682]
 * Open the printed URL. The token stays in the URL fragment, so it is never sent in a request line.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isOriginAllowed, verifyBearerToken } from "../../../sdk/ts/src/bridge.ts";
import { ZmuxClient } from "../../../sdk/ts/src/client.ts";
import { resolveSocketPath } from "../../../sdk/ts/src/socket-path.ts";
import { ScreenGateway } from "../src/gateway.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const argOf = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const socketPath = resolveSocketPath(argOf("--socket"));
const admin = await ZmuxClient.connect({ socketPath });

const bundle = await Bun.build({ entrypoints: [path.join(here, "wall.ts")], target: "browser" });
const script = await bundle.outputs[0]!.text();

const gateway = await ScreenGateway.open({
  socketPath,
  onRequest: async (req, res) => {
    if (!isOriginAllowed(req.headers.origin)) return void res.writeHead(403).end();
    if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return void res.end(fs.readFileSync(path.join(here, "wall.html")));
    }
    if (req.url === "/wall.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      return void res.end(script);
    }
    if (req.url === "/panes") {
      if (!verifyBearerToken(req.headers.authorization?.replace(/^Bearer /, ""), gateway.token)) {
        return void res.writeHead(401).end();
      }
      const snapshot = JSON.stringify((await admin.listSessions()).map((s) => ({
        id: (s as { paneId?: string }).paneId ?? (s as { id: string }).id,
      })));
      res.writeHead(200, { "Content-Type": "application/json" });
      return void res.end(snapshot);
    }
    res.writeHead(404).end();
  },
});
const port = await gateway.listen(Number(argOf("--port") ?? 7682));
console.log(`http://127.0.0.1:${port}/#${gateway.token}`);
