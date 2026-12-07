// Reads an `npm pack` tarball (js-module v1 §2: gzipped tar, package under package/) into memory.
// Pure JS ustar/pax reader on node:zlib. Only regular files are returned; links and devices are
// rejected, as are paths outside package/. Nothing is extracted to disk and nothing is executed.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const BLOCK = 512;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

const str = (buf, start, len) => {
  const s = buf.subarray(start, start + len);
  const nul = s.indexOf(0);
  return s.subarray(0, nul < 0 ? len : nul).toString("utf8");
};

function octal(buf, start, len) {
  if ((buf[start] & 0x80) !== 0) throw new Error("tarball uses base-256 sizes (file too large)");
  const s = str(buf, start, len).trim();
  if (s === "") return 0;
  if (!/^[0-7]+$/.test(s)) throw new Error("tarball header is corrupt");
  return parseInt(s, 8);
}

function paxPath(data) {
  let path;
  for (let i = 0; i < data.length; ) {
    const sp = data.indexOf(0x20, i);
    const len = Number(data.subarray(i, sp).toString("ascii"));
    if (sp < 0 || !Number.isInteger(len) || len <= 0) throw new Error("tarball pax header is corrupt");
    const rec = data.subarray(sp + 1, i + len - 1).toString("utf8");
    if (rec.startsWith("path=")) path = rec.slice(5);
    i += len;
  }
  return path;
}

/** "package/a/b" -> "a/b"; throws for anything that is not a plain path inside package/. */
function packagePath(raw) {
  if (raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new Error(`tarball contains an invalid path: ${raw}`);
  const segs = raw.split("/").filter((s) => s !== "" && s !== ".");
  if (segs.includes("..")) throw new Error(`tarball contains a path with "..": ${raw}`);
  if (segs[0] !== "package") throw new Error(`tarball contains ${raw} outside package/ (not an npm pack tarball)`);
  return segs.slice(1).join("/");
}

/** Map of package-relative path -> file content, for every regular file in the tarball. */
export function readTarball(file) {
  const tar = gunzipSync(readFileSync(file), { maxOutputLength: MAX_UNPACKED_BYTES });
  const files = new Map();
  let nextPath;
  for (let off = 0; off + BLOCK <= tar.length; ) {
    const header = tar.subarray(off, off + BLOCK);
    if (header.every((b) => b === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const data = tar.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "x") { nextPath = paxPath(data) ?? nextPath; continue; }
    if (type === "L") { nextPath = str(data, 0, data.length); continue; }
    if (type === "g") continue;
    const prefix = str(header, 345, 155);
    const name = nextPath ?? (prefix ? `${prefix}/${str(header, 0, 100)}` : str(header, 0, 100));
    nextPath = undefined;
    if (type === "5") continue;
    if (type !== "0") throw new Error(`tarball entry ${name} is not a regular file (type ${type})`);
    files.set(packagePath(name), Buffer.from(data));
  }
  return files;
}
