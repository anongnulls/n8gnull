import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

function licenseText(root, formula) {
  const read = (file) => {
    const path = NodePath.join(root, file);
    if (!NodeFS.lstatSync(path).isFile()) throw new Error(`Invalid notice for ${formula}`);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(NodeFS.readFileSync(path)).trim();
    if (!text) throw new Error(`Empty notice for ${formula}`);
    return text;
  };
  if (formula === "sqlite") {
    const header = read("include/sqlite3.h").split("\n***", 1)[0];
    if (!header.includes("The author disclaims copyright") || header.length > 1024) {
      throw new Error("Missing SQLite public domain dedication");
    }
    return `https://www.sqlite.org/copyright.html\n${header.trim()}\n*/`;
  }

  const exists = (file) => NodeFS.existsSync(NodePath.join(root, file));
  const licenses = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE-APACHE", "LICENSE-MIT"].filter(exists);
  // Where alternatives are offered, use zstd's BSD LICENSE instead of its GPL COPYING.
  if (!licenses.length && exists("COPYING")) licenses.push("COPYING");
  if (!licenses.length) throw new Error(`Missing library license for ${formula}`);
  const extra = ["LICENSE-extra", "COPYING.txt", "NOTICE", "NOTICE.txt"].filter(exists);
  return [...licenses, ...extra].map((file) => `${file}\n${read(file)}`).join("\n\n");
}

// Use only the kegs from which the actual dylibs were copied. The standalone
// Node distribution needs no Homebrew install and has an empty library list.
export function nativeNotices(libraries, nodeVersion) {
  const sections = [
    `Node.js ${nodeVersion} — see NODE_LICENSE.txt for Node.js and built-in components.\n` +
      `Additional dynamic libraries: ${libraries.size}\n` +
      "The packager rewrites dynamic library install names for loading within the app.",
  ];
  const groups = new Map();
  for (const [file, source] of libraries) {
    const root = NodePath.dirname(NodePath.dirname(source));
    const version = NodePath.basename(root);
    const formula = NodePath.basename(NodePath.dirname(root));
    if (
      file !== NodePath.basename(source) ||
      !/^[\w.+-]+\.dylib$/.test(file) ||
      NodePath.basename(NodePath.dirname(source)) !== "lib" ||
      NodePath.basename(NodePath.dirname(NodePath.dirname(root))) !== "Cellar" ||
      !/^[\w@.+-]+$/.test(formula) ||
      !/^\d[\w.+-]*$/.test(version)
    ) {
      throw new Error(`Cannot establish license provenance for ${file}`);
    }
    const key = `${formula}@${version}`;
    const group = groups.get(key) ?? { root, formula, files: [] };
    if (group.root !== root) throw new Error(`Conflicting library sources for ${key}`);
    group.files.push(file);
    groups.set(key, group);
  }
  for (const key of [...groups.keys()].sort()) {
    const { root, formula, files } = groups.get(key);
    const notice = formula === "node" ? "See NODE_LICENSE.txt." : licenseText(root, formula);
    sections.push([key, ...files.sort().map((file) => `Library: ${file}`), "", notice].join("\n"));
  }
  return sections.join("\n\n") + "\n";
}
