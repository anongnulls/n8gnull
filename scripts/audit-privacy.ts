#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Static privacy, zero-egress, manifest, dependency, WASM integrity, Trojan-Source Unicode,
 * monochrome token, and leakage audit (source + patches + dist + lockfile).
 *
 * Banned dependencies and domains are defined in strip-manifest.json.
 * Fails closed if compiled dist/ artifacts are missing unless --allow-missing-dist is passed.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const ALLOW_MISSING_DIST = process.argv.includes("--allow-missing-dist");

interface Finding {
  readonly rule: string;
  readonly file: string;
  readonly line?: number;
  readonly detail: string;
}

interface PatternSpec {
  readonly pattern: RegExp;
  readonly label: string;
}

const findings: Finding[] = [];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileBannedDomainPattern(entry: string): PatternSpec {
  const escaped = escapeRegex(entry);
  if (entry.includes("://") || entry.includes("/") || entry.includes("@")) {
    return {
      pattern: new RegExp(`${escaped}(?![A-Za-z0-9._-])`, "i"),
      label: `Banned endpoint (${entry})`,
    };
  }
  return {
    pattern: new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, "i"),
    label: `Banned domain (${entry})`,
  };
}

const FALSE_CLAIMS_AND_STORE_PATTERNS: ReadonlyArray<PatternSpec> = [
  { pattern: /\bpseudonymized product analytics\b/i, label: "False upstream telemetry notice" },
  { pattern: /\bapps\.apple\.com\b/i, label: "Upstream Apple App Store URL" },
  { pattern: /\bplay\.google\.com\b/i, label: "Upstream Google Play Store URL" },
];

const MACOS_RAW_TMP_PATTERN = new RegExp(`/${"private"}/${"tmp"}\\b`);
const PERSONAL_LEAKAGE_PATTERNS: ReadonlyArray<PatternSpec> = [
  { pattern: /\/Users\/[A-Za-z0-9._-]+\//, label: "macOS absolute user path (/Users/...)" },
  {
    pattern: /\/home\/(?!linuxbrew\/|me\/|replay-user\/)[A-Za-z0-9._-]+\//,
    label: "Linux absolute user path (/home/...)",
  },
  {
    pattern: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/,
    label: "Windows absolute user path (C:\\Users\\...)",
  },
  { pattern: MACOS_RAW_TMP_PATTERN, label: "macOS raw system tmp path literal" },
];

const BRAND_LEAKAGE_PATTERNS: ReadonlyArray<PatternSpec> = [
  { pattern: /\bT3 Code\b/, label: "Upstream user-facing brand string (T3 Code)" },
  { pattern: /\bN3 Code\b/, label: "Upstream user-facing brand string (N3 Code)" },
  { pattern: /\bt3 (?:pair|serve|browser)\b/, label: "Upstream CLI command string (t3 ...)" },
];

const USER_FACING_BRAND_LEAKAGE_PATTERNS: ReadonlyArray<PatternSpec> = [
  {
    pattern: /\(\s*equivalent to T3CODE_/,
    label: "Upstream env var name in CLI help copy",
  },
  {
    pattern:
      /["'`][^"'`\n]*\bT3CODE_(?:PORT|HOST|DEV_AUTH_TOKEN|SERVER_BROWSER_SANDBOX|DISABLE_AUTO_UPDATE)\b[^"'`\n]*(?:must|set |setting|is already using)/,
    label: "Upstream env var name in user-facing message",
  },
  {
    pattern:
      /["'`][^"'`\n]*(?:T3's browser|T3's pull request watch|\bthe T3 server\b|This environment's T3 server|T3 server is running as root|not a signalable T3 backend|owns this T3 home|for this T3 home|separate T3 home|share this T3 home|\bthe T3 home is free|Restart T3|T3 wakes you|for a T3 tool|inside a T3 thread|running in a T3 thread|a T3 thread|T3 threads|T3 thread metadata|imported T3 thread|T3 cannot hold)/,
    label: "Upstream product name in user-facing message",
  },
  {
    pattern:
      /["'`][^"'`\n]*\bt3 (?:pair|serve|browser setup|update --channel|auth connect-device approve)\b/,
    label: "Upstream CLI command name in user-facing message",
  },
  {
    pattern: /["'`][^"'`\n]*(?:\.t3code\b|\/t3code\/|t3code\/moved|t3code\/pr-|t3code-pr-|t3code-peer\b|t3code-peer-link\b|t3_session\b|t3code-backend-recovery|t3code-certificate-approvals\.json|t3code-cookie-import-|t3code-app-|\/tmp\/t3code-)[^"'`\n]*["'`]|(?:NodePath|path)\.join\([^)\n]*["'`]t3code["'`]/,
    label: "Upstream dotdir, branch, wire identifier, or cookie leak (t3code/t3_session)",
  },
];

const CANONICAL_MIT_PERMISSION_BLOCK = [
  "Permission is hereby granted, free of charge, to any person obtaining a copy",
  'of this software and associated documentation files (the "Software"), to deal',
  "in the Software without restriction, including without limitation the rights",
  "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
  "copies of the Software, and to permit persons to whom the Software is",
  "furnished to do so, subject to the following conditions:",
  "",
  "The above copyright notice and this permission notice shall be included in all",
  "copies or substantial portions of the Software.",
  "",
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
  "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
  "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
  "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
  "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
  "SOFTWARE.",
].join("\n");

const PROVENANCE_AND_LEAK_PATTERNS: ReadonlyArray<PatternSpec> = [
  { pattern: /sourceMappingURL=data:/i, label: "Inline base64 sourcemap in tracked source" },
  { pattern: /anthropic\.slack\.com/i, label: "Internal corporate Slack reference" },
  { pattern: /\.slack\.com\/archives\//i, label: "Internal Slack archive URL" },
  { pattern: /\bCLAUDE_CODE_DISABLE_MOUSE\b/, label: "Leaked internal marker" },
  { pattern: /\bCLAUDE_CODE_ACCESSIBILITY\b/, label: "Leaked internal marker" },
  { pattern: /\bGitHubCopilotChat\//, label: "Spoofed third-party OAuth/client header" },
  {
    pattern: /\b681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j\b|\b1071006060591-tmhssin2h21lcre235vtolojh4g403ep\b/,
    label: "Upstream registered Google OAuth client ID",
  },
];

const TIER3_DISALLOWED_LICENSE_RE =
  /\b(?:A?GPL|SSPL|BSL|BUSL|FSL|PolyForm|Elastic-2\.0|Commons-Clause|UNLICENSED)\b|CC-BY-NC/i;
const TIER3_DISALLOWED_PACKAGE_RE = /^(?:gsap|nvidia-|cudart-)/i;
const PERMISSIVE_SPDX_TOKEN_RE =
  /^(?:MIT|MIT-0|Apache-2\.0|BSD-[123]-Clause|ISC|Zlib|0BSD|Unlicense|CC0-1\.0|BlueOak-1\.0\.0|Unicode-3\.0|Python-2\.0|PSF-2\.0|BSL-1\.0|NCSA|Artistic-2\.0|HPND|WTFPL|PostgreSQL|bzip2-1\.0\.6|libpng-2\.0)$/i;

const PINNED_WASM_BLOBS: ReadonlyArray<{
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}> = [
  {
    path: "apps/web/src/terminal/ghostty/generated/ghostty-vt.wasm",
    sha256: "db55deece96c55d7f97ec52bdb929fda843ff15ff1ad42b29b662b67b67e611b",
    bytes: 774334,
  },
  {
    path: "apps/web/src/terminal/ghostty/generated/ghostty-write-pty.wasm",
    sha256: "5e94c2a7dc393cab0b43be85db31a81bf2d4a3aeebb656cadf779db8447f565d",
    bytes: 137,
  },
];

type Action = { path: string; url: string };
const { inspectRepository, checkLock, maskActions, defaultColors } = NodeModule.createRequire(import.meta.url)("./audit-repository.mjs");
const { strip, files, stubs } = inspectRepository() as {
  strip: {
    bannedDependencies: { js: string[] };
    bannedDomains: string[];
    devOnlyLockfileAllowlist: string[];
    explicitNetworkActions: Action[];
    allowedVendorDirs?: string[];
    allowedOAuthClientIds?: string[];
    allowedWeakCopyleft?: Array<{ package: string; license: string; scope?: string; reason?: string }>;
    allowedSourceOnlyExternalDeps?: Array<{
      package: string;
      license: string;
      reason: string;
      externalizedIn: string[];
      strippedOptionalDeps?: string[];
      noticeRef: string;
    }>;
    pinnedBinaryDigests?: Record<string, string>;
    requiredDistNotices?: string[];
  };
  files: string[];
  stubs: { themeOverrides: { path: string }[] };
};
const banned = new Set(strip.bannedDependencies.js);
const development = new Set(strip.devOnlyLockfileAllowlist);
const actions = strip.explicitNetworkActions;
const endpoints = strip.bannedDomains.map(compileBannedDomainPattern);
function textFile(file: string): string {
  const bytes = NodeFS.readFileSync(NodePath.join(REPO_ROOT, file));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Invalid UTF-8 in " + file);
  }
}

function checkDependencies(): void {
  const projects = new Set([".", "apps/server", "apps/web", "apps/desktop", "packages/shared", "scripts"]);
  const manifests = files.filter((file) => NodePath.basename(file) === "package.json");
  for (const file of manifests) {
    const pkg = JSON.parse(textFile(file));
    if (/^(?:packages|apps)\/[^/]+\/package\.json$/.test(file)) {
      projects.add(NodePath.dirname(file));
      if (pkg.private !== true) {
        findings.push({
          rule: "public-workspace-package",
          file,
          detail: 'Workspace package.json must set "private": true',
        });
      }
    }
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      if (!(section in pkg)) continue;
      const map = pkg[section];
      if (!map || Array.isArray(map) || typeof map !== "object") throw new Error("Invalid " + section + " in " + file);
      for (const [name, spec] of Object.entries(map)) {
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(String(spec))?.[1];
        for (const dep of [name, alias]) {
          if (!dep || !banned.has(dep) || (section === "devDependencies" && development.has(dep))) continue;
          findings.push({ rule: "banned-dependency", file, detail: "Banned " + section + " entry " + dep });
        }
      }
    }
  }
  for (const dir of projects) {
    const file = NodePath.posix.join(dir, "package.json");
    if (!manifests.includes(file)) throw new Error("Missing package manifest " + file);
  }
  const yaml = NodeModule.createRequire(NodePath.join(REPO_ROOT, "apps/server/package.json"))("yaml");
  const docs = yaml.parseAllDocuments(textFile("pnpm-lock.yaml"));
  if (!docs.length) throw new Error("Empty pnpm-lock.yaml");
  let runtime = 0;
  for (const doc of docs) {
    if (doc.errors.length) throw new Error("Invalid pnpm-lock.yaml");
    runtime += checkLock(doc.toJS(), banned, development, doc === docs.at(-1) ? projects : ["."]);
  }
  console.log("Inspected " + manifests.length + " package manifests and " + runtime + " runtime resolutions.");
}

const controls = /[\u202A-\u202E\u2066-\u2069\u061C\u200E\u200F\u{E0000}-\u{E007F}]/u;
const flags = /\u{1F3F4}[\u{E0061}-\u{E007A}]{5,6}\u{E007F}/gu;
const binary = /\.(?:png|webp|gif|jpe?g|woff2?|ttf|otf|icns|ico|mp[34]|mov|webm|wav|glb|zip|gz|wasm|pdf|tgz|car|dylib|sqlite|docx|epub|odt|heic|dmg)$/i;
const fixture = /\.(?:test|spec|fixture)\.[cm]?[jt]sx?$|(?:^|\/)(?:testkit|tests?|fixtures|__tests__)\//;
const metadata = new Set([
  "scripts/audit-privacy.ts", "scripts/test-egress.ts", "scripts/sync-upstream.ts", "strip-manifest.json",
  "ARCHITECTURE.md", "PRIVACY_AUDIT.md", "SECURITY.md", "THIRD_PARTY_LICENSES.txt",
]);
const domainRule = new RegExp(endpoints.map((spec) => spec.pattern.source).join("|"), "i");

function auditSources(): void {
  const brand = [...BRAND_LEAKAGE_PATTERNS, ...USER_FACING_BRAND_LEAKAGE_PATTERNS];
  let scanned = 0;
  for (const action of actions) {
    const content = textFile(action.path);
    if (maskActions(content, action.path, [action]) === content || !domainRule.test(action.url)) {
      findings.push({ rule: "undeclared-action", file: action.path, detail: "Explicit action must match source and a domain rule" });
    }
  }
  for (const file of files) {
    if (binary.test(file)) continue;
    const source = textFile(file);
    scanned++;
    if (controls.test(source) && controls.test(source.replace(flags, ""))) {
      findings.push({ rule: "trojan-source-unicode", file, detail: "Unexpected Unicode control" });
    }
    if (!metadata.has(file)) {
      for (const { pattern, label } of PROVENANCE_AND_LEAK_PATTERNS) {
        const leakMatch = pattern.exec(source);
        if (leakMatch) {
          const line = source.slice(0, leakMatch.index).split("\n").length;
          findings.push({ rule: "provenance-leak", file, line, detail: label });
        }
      }
      if (MACOS_RAW_TMP_PATTERN.test(source)) {
        const line = source.split("\n").findIndex((v) => MACOS_RAW_TMP_PATTERN.test(v)) + 1;
        findings.push({ rule: "personal-path", file, line, detail: "macOS raw system tmp path literal" });
      }
    }
    // Fixtures describe remote traffic and simulated developer environments.
    if (fixture.test(file) || file === "apps/server/scripts/acp-mock-agent.ts") continue;
    const legal = /(?:^|\/)(?:NOTICE|LICENSE)(?:\.|$)|thirdPartyLicenses/.test(file);
    const patterns = [...PERSONAL_LEAKAGE_PATTERNS];
    if (!legal && !metadata.has(file)) {
      patterns.push(...FALSE_CLAIMS_AND_STORE_PATTERNS, { pattern: domainRule, label: "Banned endpoint" });
      if (!file.startsWith("oxlint-plugin-t3code/") && file !== "third-party-licenses.config.json" &&
          !/^(?:README|CONTRIBUTING|PERF_LEDGER|AGENTS)\.md$/.test(file) &&
          !/^(?:fork-stubs-manifest|gnull-contract)\.json$/.test(file)) patterns.push(...brand);
    }
    const content = actions.some((action) => action.path === file) ? maskActions(source, file, actions) as string : source;
    for (const { pattern, label } of patterns) {
      const match = pattern.exec(content);
      if (!match) continue;
      let line = content.slice(0, match.index).split("\n").length;
      if (brand.some((item) => item.pattern === pattern)) {
        // Ignore explanatory comments and deleted patch lines, but inspect executable additions.
        line = content.split("\n").findIndex((value) => {
          if (file.endsWith(".patch") && !value.startsWith("+")) return false;
          return !/^\+?\s*(?:\/\/|\/\*|\*)/.test(value) && pattern.test(value);
        }) + 1;
        if (!line) continue;
      }
      findings.push({ rule: "source", file, line, detail: label });
    }
  }
  console.log("Checked " + scanned + " text files. Binary source assets excluded: " + (files.length - scanned));
}

function checkDistText(file: string, text: string, server: boolean): void {
  let content = text;
  if (server && domainRule.test(text)) {
    if (file.endsWith(".map")) {
      const map = JSON.parse(text);
      if (!Array.isArray(map.sources) || !Array.isArray(map.sourcesContent)) {
        throw new Error("Missing source content in " + file);
      }
      for (const [index, name] of map.sources.entries()) {
        const rel = NodePath.posix.normalize("apps/server/dist/" + name);
        const source = map.sourcesContent[index];
        if (typeof source === "string") map.sourcesContent[index] = maskActions(source, rel, actions);
      }
      content = JSON.stringify(map);
    } else {
      content = maskActions(text, file, actions, true);
    }
  }
  const hit = domainRule.exec(content);
  // Third-party package documentation includes benchmark names, not store links in the UI.
  const documentation = file.includes("/node_modules/") && file.endsWith(".md");
  if (hit || (!documentation && FALSE_CLAIMS_AND_STORE_PATTERNS.some(({ pattern }) => pattern.test(content)))) {
    findings.push({ rule: "banned-domain-in-dist", file, detail: hit?.[0] ?? "Store or telemetry notice" });
  }
  const isRuntimeBundle =
    /\.(?:[cm]?js|html?)$/i.test(file) &&
    !file.endsWith(".map") &&
    !file.includes("/node_modules/");
  if (isRuntimeBundle && content.includes("@t3tools/")) {
    findings.push({ rule: "upstream-scope-in-dist", file, detail: "Found @t3tools/ string in built runtime bundle" });
  }
}

function auditCompiledDist(): void {
  const entries = ["apps/server/dist/bin.mjs", "apps/server/dist/client/index.html", "apps/web/dist/index.html"];
  const roots = ["apps/server/dist", "apps/web/dist"];
  const app = "release/n8gnull.app/Contents";
  for (const notice of strip.requiredDistNotices ?? []) {
    entries.push(notice);
  }
  if (HostProcess.Platform.defaultValue() === "darwin") {
    entries.push(
      "apps/desktop/dist/n8gnull-desktop",
      "apps/desktop/dist/n8gnull-server",
      app + "/MacOS/n8gnull",
      app + "/Helpers/n8gnull-server",
      app + "/Info.plist",
      app + "/Resources/LICENSE",
      app + "/Resources/NOTICE",
      app + "/Resources/THIRD_PARTY_LICENSES.txt",
      app + "/Resources/NODE_LICENSE.txt",
      app + "/Resources/server/bin.mjs",
      app + "/Resources/server/client/index.html",
    );
    roots.push("apps/desktop/dist", app);
    const plistPath = NodePath.join(REPO_ROOT, app + "/Info.plist");
    if (NodeFS.existsSync(plistPath) && !NodeFS.readFileSync(plistPath, "utf8").includes("NSHumanReadableCopyright")) {
      findings.push({ rule: "missing-app-copyright", file: app + "/Info.plist", detail: "Missing NSHumanReadableCopyright" });
    }
  }
  const required = (file: string) => {
    const stat = NodeFS.lstatSync(NodePath.join(REPO_ROOT, file), { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size > 0) return true;
    if (!ALLOW_MISSING_DIST) findings.push({ rule: "missing-compiled-dist", file, detail: "Expected nonempty build output" });
    return false;
  };
  for (const file of entries) {
    if (!required(file) || !file.endsWith("/index.html")) continue;
    const source = textFile(file);
    const script = /<script\b[^>]*\bsrc=["']\/?(assets\/[\w.-]+\.js)["']/i.exec(source)?.[1];
    if (!script) findings.push({ rule: "missing-compiled-dist", file, detail: "Missing application script" });
    else required(NodePath.posix.join(NodePath.dirname(file), script));
  }
  for (const root of roots) {
    const full = NodePath.join(REPO_ROOT, root);
    if (!NodeFS.existsSync(full)) continue;
    let count = 0;
    for (const entry of NodeFS.readdirSync(full, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = NodePath.relative(REPO_ROOT, NodePath.join(entry.parentPath, entry.name));
      const baseName = NodePath.basename(file);
      if (/^LiberationSans-.*\.ttf$/i.test(baseName) || /^LICENSE_LIBERATION\b/i.test(baseName)) {
        findings.push({
          rule: "gpl-font-in-dist",
          file,
          detail: "Strong-copyleft GPL-2.0 LiberationSans font or license bundled into build output",
        });
      }
      const bytes = NodeFS.readFileSync(NodePath.join(REPO_ROOT, file));
      const text = bytes.toString("latin1");
      checkDistText(file, text, /\/server\/(?:dist\/)?[^/]+\.mjs(?:\.map)?$/.test(file));
      count++;
    }
    console.log("Inspected " + count + " files in " + root);
  }

  // Verify every registered dist notice exists and is non-empty when dist outputs are present.
  if (!ALLOW_MISSING_DIST) {
    for (const noticePath of strip.requiredDistNotices ?? []) {
      const stat = NodeFS.statSync(NodePath.join(REPO_ROOT, noticePath), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size === 0) {
        findings.push({
          rule: "missing-dist-notice",
          file: noticePath,
          detail: "Required build-output legal notice is missing or empty",
        });
      }
    }
  }
  const appPlist = NodePath.join(REPO_ROOT, "release/n8gnull.app/Contents/Info.plist");
  if (NodeFS.existsSync(appPlist)) {
    const plistText = NodeFS.readFileSync(appPlist, "utf8");
    if (!/<key>NSHumanReadableCopyright<\/key>\s*<string>[^<]+<\/string>/.test(plistText)) {
      findings.push({
        rule: "app-copyright-missing",
        file: "release/n8gnull.app/Contents/Info.plist",
        detail: "macOS .app Info.plist must set a non-empty NSHumanReadableCopyright",
      });
    }
    for (const appNotice of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
      const rel = `release/n8gnull.app/Contents/Resources/${appNotice}`;
      const stat = NodeFS.statSync(NodePath.join(REPO_ROOT, rel), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size === 0) {
        findings.push({
          rule: "app-notice-missing",
          file: rel,
          detail: `macOS .app bundle must include non-empty ${appNotice} in Contents/Resources/`,
        });
      }
    }
  }
}

function auditVendoredWasmIntegrity(): void {
  for (const blob of PINNED_WASM_BLOBS) {
    const full = NodePath.join(REPO_ROOT, blob.path);
    if (!NodeFS.existsSync(full)) {
      findings.push({
        rule: "wasm-integrity",
        file: blob.path,
        detail: `Pinned generated WASM blob is missing: ${blob.path}`,
      });
      continue;
    }
    const bytes = NodeFS.readFileSync(full);
    const actualSha256 = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    if (bytes.byteLength !== blob.bytes || actualSha256 !== blob.sha256) {
      findings.push({
        rule: "wasm-integrity",
        file: blob.path,
        detail: `Pinned WASM digest mismatch: expected ${blob.sha256} (${blob.bytes} B), got ${actualSha256} (${bytes.byteLength} B)`,
      });
    }
  }
}

function auditPierreWordsIntegrity(): void {
  const res = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(REPO_ROOT, "scripts/build-pierre-words.ts"), "--verify"],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    findings.push({
      rule: "pierre-words-integrity",
      file: "apps/web/deps/words/dist/words.wasm",
      detail: (res.stderr || res.stdout || "integrity verification failed").trim(),
    });
  }
}


function auditDefaultColors(): void {
  const targets = new Set([
    "apps/web/index.html",
    "apps/server/src/provider/CodexAuthCallbackPage.ts",
    "apps/server/src/auth/mcpOAuthHtml.ts",
    ...stubs.themeOverrides.map((item) => item.path),
    "apps/desktop/macos/main.m",
    "apps/desktop/macos/n8gnull-popouts.m",
    "apps/desktop/preview-guest/Annotation.css",
    "apps/desktop/preview-guest/AnnotationStyles.generated.ts",
    "apps/desktop/preview-guest/PickPreload.ts",
    "apps/desktop/preview-guest/RecordingCursor.ts",
  ]);
  const css = textFile("apps/web/src/n8gnull-theme.css");
  for (const file of targets) {
    const source = textFile(file);
    let active: string = defaultColors(file, source, css);
    if (file === "packages/shared/src/themePalettes.ts") {
      active = source.split("export const CLASSIC_THEME:")[0]!;
      if (!/LIGHT_THEME_COLORS/.test(active) || !/DARK_THEME_COLORS/.test(active) ||
          !/canvas:\s*"#ffffff"/i.test(active) || !/canvas:\s*"#000000"/.test(active)) {
        findings.push({ rule: "theme", file, detail: "Missing default web palettes or pure grounds" });
      }
    }
    for (const [index, raw] of active.split("\n").entries()) {
      if (/^\s*(?:\/\/|\*)/.test(raw)) continue;
      const line = index + 1;
      for (const [hex] of raw.matchAll(/(?<!&)#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b/gi)) {
        const digits = hex.toLowerCase().slice(1);
        const width = digits.length <= 4 ? 1 : 2;
        if (!digits.startsWith(digits.slice(0, width).repeat(3))) {
          findings.push({ rule: "monochrome-chroma", file, line, detail: "Chromatic hex color " + hex });
        }
      }
      for (const channels of raw.matchAll(/\brgba?\(\s*([\d.]+%?)[,\s]+([\d.]+%?)[,\s]+([\d.]+%?)|colorWith\w*Red:\s*([\d.]+)\s+green:\s*([\d.]+)\s+blue:\s*([\d.]+)/gi)) {
        const [r, g, b] = channels.slice(channels[1] ? 1 : 4);
        if (r !== g || g !== b) findings.push({ rule: "monochrome-chroma", file, line, detail: "Unequal RGB channels" });
      }
      for (const [, chroma] of raw.matchAll(/\b(?:oklch|lch|hsla?)\(\s*[\d.]+%?[,\s]+([\d.]+)/gi)) {
        if (Number(chroma) !== 0) findings.push({ rule: "monochrome-chroma", file, line, detail: "Chromatic CSS color" });
      }
      if (/\bhasShadow\s*[:=]\s*(?!\s*(?:false|NO)\b)/.test(raw)) {
        findings.push({ rule: "window-shadow", file, line, detail: "Window must be shadowless" });
      }
    }
  }

  // Verify default monochrome CSS neutralizes viewer highlights, PR badges, blur overlays, and chrome icons.
  const requiredCssRules: ReadonlyArray<{ readonly pattern: RegExp; readonly detail: string }> = [
    {
      pattern: /\[class\*="backdrop-blur"\][\s\S]*?backdrop-filter:\s*none\s*!important/,
      detail: "n8gnull-theme.css must disable backdrop-blur filters in default monochrome mode",
    },
    {
      pattern: /\[data-pdf-text-layer\]\s+\.pdf-find-match[\s\S]*?background:\s*rgba\(128,\s*128,\s*128,/,
      detail: "n8gnull-theme.css must neutralize PDF find-match highlight color in default monochrome mode",
    },
    {
      pattern: /\[data-pdf-text-layer\]\s+::selection[\s\S]*?background:\s*rgba\(128,\s*128,\s*128,/,
      detail: "n8gnull-theme.css must neutralize PDF selection highlight color in default monochrome mode",
    },
    {
      pattern: /\[data-pr-label\][\s\S]*?--label:\s*var\(--gnull-fg-muted\)\s*!important/,
      detail: "n8gnull-theme.css must neutralize chromatic --label PR badges in default monochrome mode",
    },
    {
      pattern: /\[data-chrome-icon\][\s\S]*?filter:\s*grayscale\(1\)\s*!important/,
      detail: "n8gnull-theme.css must grayscale [data-chrome-icon] in default monochrome mode",
    },
    {
      pattern: /\[data-provider-accent-color\][\s\S]*?filter:\s*grayscale\(1\)\s*!important/,
      detail: "n8gnull-theme.css must grayscale [data-provider-accent-color] in default monochrome mode",
    },
  ];
  for (const { pattern, detail } of requiredCssRules) {
    if (!pattern.test(css)) {
      findings.push({ rule: "monochrome-css-guard", file: "apps/web/src/n8gnull-theme.css", detail });
    }
  }
  const requiredComponentMarkers: ReadonlyArray<{
    readonly file: string;
    readonly marker: string;
    readonly detail: string;
  }> = [
    {
      file: "apps/web/src/components/ProjectFavicon.tsx",
      marker: "data-project-favicon",
      detail: "ProjectFavicon must mark emoji and favicon chrome with data-project-favicon",
    },
    {
      file: "apps/web/src/components/settings/ProjectIconPickerDialog.tsx",
      marker: "data-project-icon-color",
      detail: "ProjectIconPickerDialog must mark icon colors with data-project-icon-color",
    },
    {
      file: "apps/web/src/components/settings/ProjectFaviconThumbnail.tsx",
      marker: "data-project-favicon",
      detail: "ProjectFaviconThumbnail must mark favicon thumbnails with data-project-favicon",
    },
    {
      file: "apps/web/src/components/chat/TimelineToolActivityIcon.tsx",
      marker: "data-tool-activity-icon",
      detail: "TimelineToolActivityIcon must mark tool icon images with data-tool-activity-icon",
    },
    {
      file: "apps/web/src/components/chat/SnapShotAttachmentDetails.tsx",
      marker: "data-app-chrome-icon",
      detail: "SnapShotAttachmentDetails must mark app icon images with data-app-chrome-icon",
    },
    {
      file: "apps/web/src/components/settings/ProviderAccentColorPicker.tsx",
      marker: "data-provider-accent-color",
      detail: "ProviderAccentColorPicker must mark accent swatches with data-provider-accent-color",
    },
    {
      file: "apps/web/src/components/pullRequest/pullRequestPresentation.tsx",
      marker: "data-pr-label",
      detail: "pullRequestPresentation must mark PR label chips with data-pr-label",
    },
  ];
  for (const { file, marker, detail } of requiredComponentMarkers) {
    if (!textFile(file).includes(marker)) {
      findings.push({ rule: "monochrome-chrome-marker", file, detail });
    }
  }
}

function auditLicenseAndProvenance(): void {
  // 1. Canonical SPDX MIT root LICENSE body check (no custom OAuth/trademark clauses appended).
  const rootLicense = textFile("LICENSE").replace(/\r\n/g, "\n").trim();
  const blockIdx = rootLicense.indexOf(CANONICAL_MIT_PERMISSION_BLOCK);
  if (blockIdx === -1 || rootLicense.slice(blockIdx) !== CANONICAL_MIT_PERMISSION_BLOCK) {
    findings.push({
      rule: "canonical-mit-license",
      file: "LICENSE",
      detail: "Root LICENSE must match canonical SPDX MIT body verbatim with no trailing clauses",
    });
  }
  for (const noticeFile of ["NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
    const stat = NodeFS.statSync(NodePath.join(REPO_ROOT, noticeFile), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
      findings.push({
        rule: "missing-legal-notice",
        file: noticeFile,
        detail: `Required root legal notice file ${noticeFile} is missing or empty`,
      });
    }
  }
  // 2. Every allowedVendorDirs directory must contain a non-empty LICENSE* file.
  for (const vendorDir of strip.allowedVendorDirs ?? []) {
    const fullDir = NodePath.join(REPO_ROOT, vendorDir);
    if (!NodeFS.existsSync(fullDir)) {
      findings.push({
        rule: "vendor-dir-missing",
        file: vendorDir,
        detail: "Registered allowedVendorDirs directory is missing",
      });
      continue;
    }
    const entries = NodeFS.readdirSync(fullDir);
    const hasLicense = entries.some((name) => /^LICENSE(?:[._-].*)?$/i.test(name));
    if (!hasLicense) {
      findings.push({
        rule: "vendor-license-missing",
        file: vendorDir,
        detail: "Vendored directory must include a LICENSE* file",
      });
    }
  }
  // 3. Every checked-in font (.woff*, .ttf, .otf) must have an adjacent OFL/LICENSE notice file.
  for (const file of files) {
    if (!/\.(?:woff2?|ttf|otf)$/i.test(file)) continue;
    const dir = NodePath.join(REPO_ROOT, NodePath.dirname(file));
    const siblings = NodeFS.readdirSync(dir);
    if (!siblings.some((name) => /(?:^|[-.])(?:OFL|LICENSE)(?:[-.]|$)/i.test(name))) {
      findings.push({
        rule: "font-license-missing",
        file,
        detail: "Checked-in font must ship an adjacent OFL/LICENSE notice file",
      });
    }
  }

  // 4. Validate allowedOAuthClientIds and allowedSourceOnlyExternalDeps invariants.
  if (
    strip.allowedOAuthClientIds !== undefined &&
    (!Array.isArray(strip.allowedOAuthClientIds) ||
      strip.allowedOAuthClientIds.some((id) => typeof id !== "string" || id.trim().length === 0))
  ) {
    findings.push({
      rule: "oauth-allowlist-invalid",
      file: "strip-manifest.json",
      detail: "allowedOAuthClientIds must be an array of non-empty strings",
    });
  }

  const patchFiles = files.filter((f) => f.startsWith("patches/"));
  const allowedSourceOnlyNames = new Set<string>();
  for (const entry of strip.allowedSourceOnlyExternalDeps ?? []) {
    const pkgName = entry.package?.trim() ?? "";
    if (!pkgName || pkgName.includes("*")) {
      findings.push({
        rule: "source-only-dep-invalid",
        file: "strip-manifest.json",
        detail: `allowedSourceOnlyExternalDeps entry must declare an exact non-wildcard package name`,
      });
      continue;
    }
    allowedSourceOnlyNames.add(pkgName);
    if (TIER3_DISALLOWED_PACKAGE_RE.test(pkgName) || TIER3_DISALLOWED_LICENSE_RE.test(entry.license ?? "")) {
      findings.push({
        rule: "source-only-dep-forbidden",
        file: "strip-manifest.json",
        detail: `Disallowed package or Tier-3 license in allowedSourceOnlyExternalDeps: ${pkgName}`,
      });
    }
    if (!Array.isArray(entry.externalizedIn) || entry.externalizedIn.length === 0) {
      findings.push({
        rule: "source-only-dep-externalized",
        file: "strip-manifest.json",
        detail: `${pkgName} must declare non-empty externalizedIn build config paths`,
      });
    } else {
      for (const cfgPath of entry.externalizedIn) {
        if (!NodeFS.existsSync(NodePath.join(REPO_ROOT, cfgPath))) {
          findings.push({
            rule: "source-only-dep-externalized",
            file: cfgPath,
            detail: `externalizedIn path for ${pkgName} does not exist`,
          });
        }
      }
    }
    const noticePath = entry.noticeRef?.trim() ?? "";
    if (!noticePath || !NodeFS.existsSync(NodePath.join(REPO_ROOT, noticePath)) || !textFile(noticePath).includes(pkgName)) {
      findings.push({
        rule: "source-only-dep-notice",
        file: noticePath || "strip-manifest.json",
        detail: `noticeRef for ${pkgName} must exist and name the package`,
      });
    }
    const patchSlug = pkgName.replaceAll("/", "__");
    for (const patchFile of patchFiles) {
      if (patchFile.includes(patchSlug)) {
        findings.push({
          rule: "source-only-dep-patched",
          file: patchFile,
          detail: `allowedSourceOnlyExternalDeps package ${pkgName} must remain unmodified (no patches/)`,
        });
      }
    }
  }

  // 5. Static Tier-3 SPDX license scan across installed node_modules referenced by pnpm-lock.yaml.
  const pnpmStoreDir = NodePath.join(REPO_ROOT, "node_modules/.pnpm");
  if (NodeFS.existsSync(pnpmStoreDir)) {
    const allowedWeakNames = new Set((strip.allowedWeakCopyleft ?? []).map((item) => item.package));
    const isDevAllowlisted = (pkgName: string): boolean =>
      strip.devOnlyLockfileAllowlist.some((pattern) =>
        pattern.endsWith("*") ? pkgName.startsWith(pattern.slice(0, -1)) : pkgName === pattern,
      );
    const hasPermissiveOrAlternative = (expr: string): boolean => {
      if (!/\bOR\b/i.test(expr)) return false;
      const parts = expr
        .replace(/[()]/g, " ")
        .split(/\bOR\b/i)
        .map((part) => part.trim())
        .filter(Boolean);
      return parts.some((part) => PERMISSIVE_SPDX_TOKEN_RE.test(part));
    };
    const seen = new Set<string>();
    for (const storeEntry of NodeFS.readdirSync(pnpmStoreDir, { withFileTypes: true })) {
      if (!storeEntry.isDirectory() || storeEntry.name === "node_modules") continue;
      const innerNodeModules = NodePath.join(pnpmStoreDir, storeEntry.name, "node_modules");
      if (!NodeFS.existsSync(innerNodeModules)) continue;
      const scanPkgDir = (pkgDir: string, pkgName: string) => {
        const key = `${storeEntry.name}/${pkgName}`;
        if (seen.has(key)) return;
        seen.add(key);
        const manifestPath = NodePath.join(pkgDir, "package.json");
        if (!NodeFS.existsSync(manifestPath)) return;
        let pkgJson: { license?: unknown; licenses?: unknown };
        try {
          pkgJson = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
            license?: unknown;
            licenses?: unknown;
          };
        } catch {
          return;
        }
        const rawLicense =
          typeof pkgJson.license === "string"
            ? pkgJson.license
            : pkgJson.license && typeof pkgJson.license === "object" && "type" in pkgJson.license
              ? String((pkgJson.license as { type?: unknown }).type ?? "")
              : "";
        if (!rawLicense) return;
        if (allowedSourceOnlyNames.has(pkgName) || allowedWeakNames.has(pkgName) || isDevAllowlisted(pkgName)) {
          return;
        }
        if (TIER3_DISALLOWED_PACKAGE_RE.test(pkgName)) {
          findings.push({
            rule: "tier3-dependency-license",
            file: "pnpm-lock.yaml",
            detail: `Disallowed proprietary package resolved in lockfile: ${pkgName}`,
          });
          return;
        }
        if (TIER3_DISALLOWED_LICENSE_RE.test(rawLicense) && !hasPermissiveOrAlternative(rawLicense)) {
          findings.push({
            rule: "tier3-dependency-license",
            file: "pnpm-lock.yaml",
            detail: `Disallowed Tier-3 license "${rawLicense}" on resolved package ${pkgName}`,
          });
        }
      };
      for (const child of NodeFS.readdirSync(innerNodeModules, { withFileTypes: true })) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue;
        if (child.name.startsWith("@")) {
          const scopeDir = NodePath.join(innerNodeModules, child.name);
          if (!NodeFS.existsSync(scopeDir)) continue;
          for (const scoped of NodeFS.readdirSync(scopeDir, { withFileTypes: true })) {
            if (!scoped.isDirectory() && !scoped.isSymbolicLink()) continue;
            scanPkgDir(NodePath.join(scopeDir, scoped.name), `${child.name}/${scoped.name}`);
          }
        } else {
          scanPkgDir(NodePath.join(innerNodeModules, child.name), child.name);
        }
      }
    }
  }
}

checkDependencies();
auditLicenseAndProvenance();
auditSources();
auditDefaultColors();
NodeChildProcess.execFileSync(process.execPath, [NodePath.join(REPO_ROOT, "scripts/check-icons.mjs")], { stdio: "inherit" });
auditVendoredWasmIntegrity();
for (const [relPath, expectedSha] of Object.entries(strip.pinnedBinaryDigests ?? {})) {
  const full = NodePath.join(REPO_ROOT, relPath);
  if (!NodeFS.existsSync(full)) {
    findings.push({ rule: "binary-digest", file: relPath, detail: "Pinned binary missing" });
    continue;
  }
  const actual = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(full)).digest("hex");
  if (actual !== expectedSha) {
    findings.push({ rule: "binary-digest", file: relPath, detail: `SHA-256 mismatch: expected ${expectedSha.slice(0, 12)}, got ${actual.slice(0, 12)}` });
  }
}
auditPierreWordsIntegrity();
auditCompiledDist();

if (findings.length > 0) {
  console.error(`\n[audit:privacy] FAILED with ${findings.length} violation(s):\n`);
  for (const f of findings.slice(0, 80)) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    console.error(`  - [${f.rule}] ${loc} — ${f.detail}`);
  }
  if (findings.length > 80) {
    console.error(`  ... and ${findings.length - 80} more.`);
  }
  process.exit(1);
}

console.log(ALLOW_MISSING_DIST ? "Source-only audit passed (build requirements skipped)." : "Source and build audit passed.");
