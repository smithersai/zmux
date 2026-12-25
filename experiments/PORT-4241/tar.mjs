// Minimal ustar reader/writer. Output is byte-for-byte reproducible.
import zlib from "node:zlib";

const field = (block, at, len) =>
  block.toString("utf8", at, at + len).replace(/\0.*$/s, "").trim();

/** Read regular files from a .tar.gz buffer into a Map of name -> Buffer. */
export function readTarGz(archive) {
  const tar = zlib.gunzipSync(archive);
  const files = new Map();
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const head = tar.subarray(at, at + 512);
    const size = Number.parseInt(field(head, 124, 12) || "0", 8);
    const end = at + 512 + size;
    if (!Number.isSafeInteger(size) || end > tar.length) {
      throw new Error("truncated or malformed tar archive");
    }
    const type = String.fromCharCode(head[156]);
    if (type === "0" || type === "\0") {
      files.set(field(head, 0, 100).replace(/^\.\//, ""), tar.subarray(at + 512, end));
    }
    at = at + 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** Write [{ name, data, mode }] as a deterministic .tar.gz buffer. */
export function writeTarGz(entries) {
  const blocks = [];
  for (const { name, data, mode = 0o644 } of entries) {
    if (Buffer.byteLength(name) > 100) throw new Error(`tar name too long: ${name}`);
    const body = Buffer.from(data);
    const head = Buffer.alloc(512);
    const octal = (value, at, len) =>
      head.write(`${value.toString(8).padStart(len - 1, "0")}\0`, at);
    head.write(name, 0);
    octal(mode, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(body.length, 124, 12);
    octal(499162500, 136, 12);
    head.write("        ", 148);
    head.write("0", 156);
    head.write("ustar\u000000", 257);
    let sum = 0;
    for (const byte of head) sum += byte;
    head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
}
