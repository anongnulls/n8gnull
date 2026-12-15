// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Build-time filesystem license generator.

import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import {
  generateThirdPartyLicenseManifest,
  syncThirdPartyLicenseNotices,
  type ThirdPartyLicenseEntry,
} from "./lib/third-party-licenses.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const configFile = NodePath.join(REPO_ROOT, "third-party-licenses.config.json");
const outputFile = NodePath.join(REPO_ROOT, "THIRD_PARTY_LICENSES.txt");
const nodeLicenseFile = NodePath.join(REPO_ROOT, "scripts/licenses/NODE_LICENSE.txt");

await syncThirdPartyLicenseNotices(configFile);

const manifest = await generateThirdPartyLicenseManifest({
  configFile,
  packageManifests: [
    { bundle: "server", path: NodePath.join(REPO_ROOT, "apps/server/package.json") },
    { bundle: "web", path: NodePath.join(REPO_ROOT, "apps/web/package.json") },
    { bundle: "desktop", path: NodePath.join(REPO_ROOT, "apps/desktop/package.json") },
  ],
});

const nodeLicenseText = (await NodeFSP.readFile(nodeLicenseFile, "utf8")).trim();

// These native variants share the parent package's version and license.
// Include all locked targets so the checked-in notices are host independent.
const nativeFamilies = new Map([
  ["@ff-labs/fff-node", "@ff-labs/fff-bin-"],
  ["ffi-rs", "@yuuang/ffi-rs-"],
  ["@napi-rs/canvas", "@napi-rs/canvas-"],
]);
const yaml = NodeModule.createRequire(NodePath.join(REPO_ROOT, "apps/server/package.json"))("yaml");
const lock = await NodeFSP.readFile(NodePath.join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
const packages = Object.keys(yaml.parseAllDocuments(lock).at(-1).toJS().packages);
const variants = new Map<string, ThirdPartyLicenseEntry>();
for (const parent of manifest.entries) {
  const prefix = nativeFamilies.get(parent.name);
  if (!prefix || !parent.version) continue;
  const suffix = `@${parent.version}`;
  for (const id of packages) {
    if (!id.startsWith(prefix) || !id.endsWith(suffix)) continue;
    variants.set(id, {
      ...parent,
      name: id.slice(0, -suffix.length),
      noticeText: `Native build of ${parent.name}${suffix}. See that entry for the full license text.`,
    });
  }
}
const normalizedEntries = manifest.entries.filter((entry) => {
  const variant = variants.get(`${entry.name}@${entry.version}`);
  if (variant && variant.license !== entry.license) {
    throw new Error(`Native license differs from the parent package for ${entry.name}`);
  }
  return !variant;
});
const mergedEntries: ReadonlyArray<ThirdPartyLicenseEntry> = [
  ...normalizedEntries,
  ...variants.values(),
  {
    kind: "custom" as const,
    name: "nodejs",
    version: "26.15.0",
    license: "MIT",
    bundles: ["desktop"],
    sourceUrl: "https://github.com/nodejs/node/blob/v26.15.0/LICENSE",
    noticeText: nodeLicenseText,
  },
].sort((a, b) => a.name.localeCompare(b.name));

function formatEntry(entry: ThirdPartyLicenseEntry): string {
  const versionSuffix = entry.version ? `@${entry.version}` : "";
  const header = `${entry.name}${versionSuffix} [${entry.license}]`;
  const lines = [header, `Bundles: ${entry.bundles.join(", ")}`];
  if (entry.sourceUrl) {
    lines.push(`Source: ${entry.sourceUrl}`);
  }
  const noticeText = entry.kind === "package" && !entry.name.startsWith("@betteroffice/fonts")
    ? entry.noticeText.trim().replace(/[ \t]+$/gm, "").replace(/^ +\t/gm, "        ")
    : entry.noticeText.trim();
  lines.push("-".repeat(Math.min(72, Math.max(24, header.length))), noticeText);
  return lines.join("\n");
}

const sections = [
  `THIRD-PARTY LICENSES AND NOTICES FOR n8gnull
==============================================

0. Local Source Build Third-Party Notice
----------------------------------------
n8gnull is distributed from source only (no prebuilt public binaries). The MIT
License in LICENSE applies strictly to n8gnull's own source code and fork
modifications. Local builds from source include third-party components under
their own respective licenses:
- Zero Electron / Chromium and zero LGPL libffmpeg are bundled. The native
  macOS desktop shell links system Cocoa/WKWebView frameworks and uses
  vercel-labs/scriptc (Apache-2.0 build-time desktop core compiler).
- Node.js 26.15.0 and any dynamic libraries copied into Contents/Helpers/.
  See Contents/Resources/NODE_LICENSE.txt for the Node.js license and bundled
  component notices. NATIVE_LICENSES.txt in the same directory lists the
  additional libraries and license texts for this particular build.
- pdfjs-dist bundled assets: PDFium Foxit standard fonts (BSD-3-Clause;
  GPL-2.0 LiberationSans fonts are strictly excluded) and WASM decoders
  (jbig2.wasm BSD-3-Clause/Apache-2.0, openjpeg.wasm BSD-2-Clause,
  qcms_bg.wasm MIT, quickjs-eval.wasm MIT/Apache-2.0; notices included below).
- @pierre/diffs@1.7.0-beta.4 (Apache-2.0, modified): patched via
  patches/@pierre__diffs@1.7.0-beta.4.patch with Apache-2.0 §4(b)
  modification notices on all modified JS/TS files.
- @anthropic-ai/claude-agent-sdk (unmodified, externalized in node_modules with
  Anthropic's verbatim LICENSE.md; Copyright (c) Anthropic PBC, All rights
  reserved, subject to Anthropic's Commercial / SDK Terms of Service).
  NON-REDISTRIBUTABLE LOCAL BUILD NOTICE: Locally built n8gnull.app bundles
  that copy node_modules are strictly for personal local use and must NOT be
  redistributed.
- Build-time devDependencies include lightningcss (MPL-2.0;
  https://github.com/parcel-bundler/lightningcss), caniuse-lite (CC-BY-4.0;
  https://github.com/browserslist/caniuse-lite), and @pierre/wat-tools
  (Apache-2.0; vendored under apps/web/deps/words).
- Dual-licensed dependencies: dompurify is elected under Apache-2.0 (of
  MPL-2.0 OR Apache-2.0) and jszip is elected under MIT (of MIT OR
  GPL-3.0-or-later).
- Default source builds compile BrowserImport out via N8GNULL_DISABLE_BROWSER_IMPORT=1.

1. Upstream Project
-------------------
n8gnull is an unofficial community fork of jasonkneen/n3code (n3-code), itself
a non-Electron native macOS fork of pingdotgg/t3code.
Copyright (c) 2026 T3 Tools Inc.
Copyright (c) 2026 Jason Kneen and n3code contributors
Copyright (c) 2026 n8gnull contributors (fork modifications)
Licensed under the MIT License. See LICENSE in the repository root.

2. Retained Official Lab Agent SDKs & Provider Terms of Service Boundaries
--------------------------------------------------------------------------
n8gnull is independent and not affiliated with any model or agent provider.
Use of any external provider CLI, subscription, or API key remains governed
by that provider's own Terms of Service:
- Anthropic Claude (@anthropic-ai/claude-agent-sdk — Proprietary / Commercial
  SDK license terms; kept external & unmodified in node_modules; Claude Code
  CLI governed by Anthropic Terms of Service)
- OpenAI Codex (local Codex CLI / MCP protocol adapters; governed by OpenAI
  Terms of Use)
- Meta Muse (@muse-code/sdk — MIT; service governed by Meta terms)
- Google Antigravity / Gemini (optional local CLI integration; governed by
  Google Terms of Service)
- Cursor (optional provider: @cursor/sdk is NOT bundled or redistributed;
  users who opt in install @cursor/sdk locally under Cursor's Terms of Service)
- Additional optional local CLI/ACP providers (xAI Grok, Kiro, Pi, OpenCode,
  Kimi, Qwen, MiniMax): invoked strictly from user-installed local binaries
  under each provider's respective terms.

3. WebAssembly source and build provenance
---------------------------------------
- @pierre/words (apps/web/deps/words, Apache-2.0)
  Upstream: pierrecomputer/pierre@b049b9e (fork commit 7c04b7f185a34ab3fd80aec53e7e6b9fb780619d)
  Local build uses vendored WAT, TypeScript, WAT tools and Unicode 17 tables.
  Generated dist/words.wasm SHA-256: 4d22e6e550ecb3676940c12d884dfce08cc4a560979822e56b501a70b2fd8c54 (0 host/WASI imports)
  Embedded data in words.wasm:
  - Named character references converted from WHATWG HTML entities.json
    (https://html.spec.whatwg.org/entities.json, CC-BY-4.0).
  - East Asian Width ranges from Unicode, Inc. (Unicode-3.0).
  - STIX Two Math glyph metrics and constants (SIL OFL 1.1).
  See the data notices below for license texts and attribution.
  Verify offline with node scripts/build-pierre-words.ts --verify
- libghostty-vt (MIT, revision 573c4a21e02311ae87844af26b6a7a179f82858e)
  Built with Zig 0.17.0 from the Ghostty source pinned in native/libghostty-vt/VERSION.
  The PTY callback comes from apps/web/scripts/ghostty-write-pty.zig.

4. Removed Dependencies
-----------------------
The following upstream packages are NOT included in n8gnull:
- @cursor/sdk / @cursor/sdk-* (Proprietary Anysphere SDK & 18 MB patch) — removed
- heic-to (LGPL-3.0) — removed
- lamejs / @breezystack/lamejs (LGPL-3.0) — removed
- posthog-js / posthog-node — removed
- @clerk/* — removed
- gt-react / gt-i18n — replaced by MIT zero-dep @t3tools/gt-noop
- @statsig/* — replaced by MIT zero-dep @t3tools/statsig-noop

5. Complete Production Dependency & Custom Third-Party Notices (${String(mergedEntries.length)} entries)
======================================================================================`,
  ...mergedEntries.map(formatEntry),
];

await NodeFSP.writeFile(outputFile, `${sections.join("\n\n").replace(/\r\n?/g, "\n")}\n`, "utf8");
console.log(
  `[licenses:sync] Wrote ${NodePath.relative(REPO_ROOT, outputFile)} (${String(mergedEntries.length)} notices).`,
);
