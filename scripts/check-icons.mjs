import * as NodeFS from "node:fs";
import { PNG } from "pngjs";

function checkImage(bytes, name, size) {
  const { width, height, data } = PNG.sync.read(bytes);
  if (width !== height || (size && width !== size)) throw new Error(`Invalid dimensions for ${name}`);
  let visible = false;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    visible = true;
    if (data[i] !== data[i + 1] || data[i] !== data[i + 2]) {
      throw new Error(`Non-neutral pixel in ${name} at offset ${i / 4}`);
    }
  }
  if (!visible) throw new Error(`Empty icon in ${name}`);
}

const assets = new URL("../apps/web/public/", import.meta.url);
for (const name of [
  "../../desktop/resources/icon.png",
  "apple-touch-icon.png",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "icon-192x192.png",
  "icon-512x512.png",
]) {
  checkImage(NodeFS.readFileSync(new URL(name, assets)), name);
}

// Browsers can select any of the embedded PNGs, depending on display density.
const ico = NodeFS.readFileSync(new URL("favicon.ico", assets));
const count = ico.readUInt16LE(4);
if (ico.readUInt32LE(0) !== 65536 || !count || 6 + count * 16 > ico.length) {
  throw new Error("Invalid favicon directory");
}
for (let i = 0; i < count; i++) {
  const entry = 6 + i * 16;
  const length = ico.readUInt32LE(entry + 8);
  const start = ico.readUInt32LE(entry + 12);
  if (start < 6 + count * 16 || start + length > ico.length) throw new Error("Invalid icon bounds");
  checkImage(ico.subarray(start, start + length), `favicon.ico entry ${i}`, ico[entry] || 256);
}
console.log(`Checked 6 PNG icons and ${count} embedded favicon images.`);
