import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../demo/index.html", import.meta.url), "utf8");
const script = html.split('<script type="module">')[1].split("</script>")[0];
const flush = () => new Promise(resolve => setImmediate(resolve));

function demo() {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    static CLOSED = 3;
    sent = [];
    constructor() { sockets.push(this); }
    open() { this.readyState = Socket.OPEN; return this.onopen(); }
    close() { this.readyState = 2; } // The close event arrives separately.
    send(frame) { this.sent.push(JSON.parse(frame)); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    async reply(method, result) {
      const request = this.sent.at(-1);
      expect(request.method).toBe(method);
      this.receive({ id: request.id, result });
      await flush();
    }
  }

  const document = {
    getElementById: id => nodes[id],
    createElement: element,
    querySelectorAll: () => [],
  };
  function element() {
    return {
      children: [], textContent: "", value: "",
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.append(child); },
      addEventListener(type, handler) { this[type] = handler; },
      setAttribute(name, value) { this[name] = value; },
      focus() { document.activeElement = this; },
    };
  }
  const nodes = Object.fromEntries([...html.matchAll(/id="([\w-]+)"/g)].map(([, id]) => [id, element()]));
  nodes["ws-token"].value = "fixture";
  runInNewContext(script, {
    WebSocket: Socket, document, location: { protocol: "http:", host: "test.invalid", hash: "" },
    URLSearchParams, TextDecoder, TextEncoder, btoa, atob,
  });
  function connect() {
    nodes["connect-form"].submit({ preventDefault() {} });
    return sockets.at(-1);
  }
  return { nodes, document, connect };
}

async function attach(socket) {
  await socket.reply("daemon.ping", {});
  await socket.reply("client.attach", {
    clientId: "c", paneId: "p", sessionId: "s", generation: 1, replayEndOffset: 0,
  });
  await socket.reply("mux.snapshot", { sessions: [] });
}

test("an attached terminal leaves Tab navigation alone until raw input is explicitly enabled", async () => {
  const { nodes, document, connect } = demo();
  const socket = connect();
  const opened = socket.open();
  await attach(socket);
  await opened;
  const term = nodes["terminal-view"];
  const raw = nodes["btn-raw"];
  const key = (key, shiftKey = false) => {
    let prevented = false;
    term.keydown({ key, shiftKey, preventDefault() { prevented = true; } });
    return prevented;
  };
  expect(html).toMatch(/id="btn-raw"[^]*id="terminal-view"[^>]*tabindex="0"[^]*id="cmd-input"/);
  term.focus();
  expect(key("Tab")).toBe(false);
  expect(key("Tab", true)).toBe(false);
  expect(key("Escape")).toBe(false);
  expect(socket.sent).toHaveLength(3);
  expect(raw.disabled).toBe(false);
  raw.focus();
  raw.click();
  expect(document.activeElement).toBe(term);
  expect(raw["aria-pressed"]).toBe("true");
  expect(nodes["input-hint"].textContent).toContain("Esc");
  expect(key("Tab")).toBe(true);
  expect(socket.sent.at(-1).params.key).toBe("Tab");
  await socket.reply("session.sendKey", {});
  expect(key("Tab", true)).toBe(true);
  expect(atob(socket.sent.at(-1).params.dataBase64)).toBe("\x1b[Z");
  await socket.reply("session.send", {});
  expect(key("Escape", true)).toBe(true);
  expect(socket.sent.at(-1).params.key).toBe("Escape");
  await socket.reply("session.sendKey", {});
  expect(key("Escape")).toBe(true);
  expect(document.activeElement).toBe(raw);
  expect(raw["aria-pressed"]).toBe("false");
  expect(key("Tab")).toBe(false);
  expect(socket.sent).toHaveLength(6);
});

test("a retired socket cannot reject a new ping, change status or append stale output", async () => {
  const { nodes, connect } = demo();
  const old = connect();
  const oldOpen = old.open();
  const current = connect();
  const currentOpen = current.open();
  expect(old.readyState).toBe(2);
  expect(current.sent[0].method).toBe("daemon.ping");
  old.onclose({ code: 1000 });
  old.onerror();
  old.receive({ id: current.sent[0].id, error: { message: "stale" } });
  await oldOpen;
  expect(nodes["status-text"].textContent).toBe("connected");
  await attach(current);
  await currentOpen;
  expect(nodes["pane-meta"].textContent).toContain("pane=p");
  const output = { method: "pane_output", params: { pane_id: "p", generation: 1, offset: 0, data_base64: btoa("ok") } };
  old.receive(output);
  expect(nodes["terminal-view"].textContent).toBe("");
  current.receive(output);
  expect(nodes["terminal-view"].textContent).toBe("ok");
  expect(nodes["status-text"].textContent).toBe("connected");
  nodes["btn-raw"].click();
  nodes["terminal-view"].keydown({ key: "Tab", preventDefault() {} });
  current.onclose({ code: 1006 });
  await flush();
  expect(nodes["status-text"].textContent).toBe("closed (1006)");
  expect(nodes["btn-raw"].disabled).toBe(true);
  expect(nodes["btn-raw"]["aria-pressed"]).toBe("false");
});

test("reconnect during detach cannot start an old session on the replacement socket", async () => {
  const { nodes, connect } = demo();
  const old = connect();
  const opened = old.open();
  await attach(old);
  await opened;
  const switching = nodes["btn-new-session"].click();
  expect(old.sent.at(-1).method).toBe("client.detach");
  const current = connect();
  const opening = current.open();
  await flush();
  expect(current.sent.map(frame => frame.method)).toEqual(["daemon.ping"]);
  await switching;
  await attach(current);
  await opening;
  expect(current.sent[1].params.paneId).toBe("demo");
});
