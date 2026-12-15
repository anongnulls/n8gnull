import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

// Map each compressed face to its own attribution, even when several styles
// share a license or a single face combines glyphs from multiple sources.
function sources(family) {
  if (family === "BetterOfficeBaseLatin") return ["BaseLatin-NotoSans", "BaseLatin-NotoSansSymbols2"];
  if (/^Liberation(Mono|Sans|Serif)$/.test(family)) return ["Liberation"];
  if (/^Noto(Sans|Naskh)Arabic$/.test(family)) return ["NotoArabic"];
  if (/^Noto(Sans|Serif)(SC|TC|JP|KR)$/.test(family)) return ["NotoCJK"];
  return [family];
}

export function officeFontCatalog() {
  const web = NodeModule.createRequire(new URL("../../apps/web/package.json", import.meta.url));
  const requireFont = NodeModule.createRequire(web.resolve("@betteroffice/fonts/package.json"));
  const catalog = new Map();
  for (const pack of ["fonts", "fonts-latin", "fonts-cjk"]) {
    const dir = NodePath.dirname(requireFont.resolve(`@betteroffice/${pack}/package.json`));
    const assets = NodePath.join(dir, "assets");
    const manifest = pack === "fonts" ? "base-latin.json" : "manifest.json";
    const { faces } = JSON.parse(NodeFS.readFileSync(NodePath.join(assets, manifest), "utf8"));
    for (const { file } of faces) {
      const match = /^(([A-Za-z0-9]+)-[A-Za-z]+)\.(ttf|otf)\.zst$/.exec(file);
      if (!match || catalog.has(match[1])) throw new Error("Unexpected Office font " + file);
      const [, face, family, extension] = match;
      const notices = sources(family).map((name) =>
        NodeFS.readFileSync(NodePath.join(dir, "LICENSES", "OFL-" + name + ".txt"), "utf8")
          .replace(/\r\n?/g, "\n").trim(),
      );
      catalog.set(face, {
        extension,
        asset: NodePath.join(assets, file),
        notices,
        text: notices.join("\n\n") + "\n",
      });
    }
  }
  if (!catalog.size) throw new Error("Empty Office font catalog");
  return catalog;
}

// Vite inserts its content hash between the original font extension and .zst.
// Check the actual bytes as well as the filename before attributing each face.
export function officeFontFiles(dir, catalog) {
  const pending = new Map(catalog);
  const copies = new Map();
  for (const file of NodeFS.readdirSync(dir)) {
    if (!/\.zst$/i.test(file)) continue;
    const match = /^([A-Za-z0-9]+-[A-Za-z]+)\.(otf|ttf)-[\w-]+\.zst$/.exec(file);
    const entry = match && pending.get(match[1]);
    if (!entry || entry.extension !== match[2]) throw new Error("Unexpected compressed asset " + file);
    const emitted = NodePath.join(dir, file);
    if (!NodeFS.lstatSync(emitted).isFile() ||
      !NodeFS.readFileSync(emitted).equals(NodeFS.readFileSync(entry.asset))) {
      throw new Error("Office font differs from installed package " + file);
    }
    pending.delete(match[1]);
    copies.set(match[1] + "-OFL.txt", entry.text);
  }
  if (pending.size) throw new Error("Missing Office font " + pending.keys().next().value);
  return copies;
}
