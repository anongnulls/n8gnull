// Read and validate repository data without loading any workflow or project code.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { officeFontCatalog, officeFontFiles } from "./lib/office-font-notices.mjs";

const root = NodePath.resolve(import.meta.dirname, "..");
const verbs = {
  install: "install",
  build: "build",
  auditPrivacy: "audit-privacy",
  testEgress: "test-egress",
  syncUpstream: "sync-upstream",
  check: "check",
};
const project = "n8gnull";
const upstream = "jasonkneen/n3code";
const tagPattern = String.raw`^(n3code-baseline|v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?)$`;
const excluded = [
  ".agents", ".claude", ".cursor", ".cursorrules", ".codex", ".opencode", ".gemini",
  ".vscode", ".zed", "CLAUDE.md", ".github/copilot-instructions.md",
];
const forbiddenMetaSchemas = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "http://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-07/schema#",
]);

function requireThat(ok, message) {
  if (!ok) throw new Error("Repository audit: " + message);
}

function text(value, field) {
  requireThat(typeof value === "string" && value.trim() !== "", "missing or empty " + field);
}

function record(value, field, keys) {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value), "invalid " + field);
  if (keys) {
    requireThat(Object.keys(value).every((key) => keys.includes(key)), "unexpected field in " + field);
  }
  if (Object.hasOwn(value, "$schema")) {
    text(value.$schema, field + ".$schema");
    requireThat(!forbiddenMetaSchemas.has(value.$schema), "invalid meta-schema URI in " + field + ".$schema");
  }
}

function strings(items, field, min = 1) {
  requireThat(Array.isArray(items) && items.length >= min, "missing or empty " + field);
  items.forEach((value) => text(value, field));
  requireThat(new Set(items).size === items.length, "duplicate entry in " + field);
}

export function localPath(value) {
  text(value, "path");
  const relative = value.replace(/\/$/, "");
  requireThat(
    !/[\\:\u0000-\u001f]/.test(relative) &&
      relative.split("/").every((part) => part && ![".", "..", ".git"].includes(part)),
    "invalid relative path",
  );
  return relative;
}

function sourcePath(value, directoryAllowed = false) {
  const relative = localPath(value);
  const absolute = NodePath.join(root, relative);
  const info = NodeFS.lstatSync(absolute, { throwIfNoEntry: false });
  requireThat(
    info && ((info.isFile() && info.size > 0) || (directoryAllowed && info.isDirectory())) &&
      NodeFS.realpathSync(absolute) === absolute,
    "missing or linked source path " + relative,
  );
  return absolute;
}

function read(relative) {
  return NodeFS.readFileSync(sourcePath(relative), "utf8");
}

const sdk = "@anthropic-ai/claude-agent-sdk";
const externalList = "scripts/lib/cli-external-packages.ts";
const serverBuild = "apps/server/vite.config.ts";
const blockedPackage = /^(?:gsap$|nvidia-|cudart-|@photon-ai\/(?:slack|whatsapp-business)$|bws$|prime-agent$)/i;
export const binaryExtension = /\.(?:png|webp|gif|jpe?g|woff2?|ttf|otf|icns|ico|mp[34]|mov|webm|wav|glb|zip|gz|wasm|pdf|tgz|car|dylib|sqlite|docx|epub|odt|heic|dmg|node|so|dll|exe|tflite|onnx|pt|pth|safetensors|bin|gguf|pv|ppn|ogg|opus|flac|m4a|aac|zst|whl|jar|vsix|deb|rpm)$/i;

export function fontNotice(file) {
  return file.replace(/(?:-Regular)?\.(?:woff2?|ttf|otf)$/i, "-OFL.txt");
}

export function validateFont(file, notice) {
  // The aggregate may use separators and hard wrapping. Require every
  // word of the checked-in license body in the original order.
  const words = (value) => value.toLowerCase().match(/[a-z0-9]+/g)?.join(" ");
  const reference = JSON.parse(read("third-party-licenses/spdx/v3.28.0/OFL-1.1.json"));
  const body = words(reference.licenseText);
  requireThat(body && words(notice)?.includes(body), "incomplete font notice " + file);
  if (file.endsWith("/SymbolsNerdFontMono-OFL.txt")) {
    requireThat(/Pomicons/i.test(notice) && /Apache/i.test(notice) &&
      /CC-BY-4\.0|Creative Commons Attribution 4\.0/i.test(notice),
      "missing symbol font component attributions");
  }
}

export function validateSdkSources(entry, files, load = read) {
  const code = (path) => load(path).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  const prefixes = code(externalList);
  const build = code(serverBuild);
  const list = /const\s+CLI_RUNTIME_EXTERNAL_PREFIXES\s*=\s*\[([^\]]*)\]/.exec(prefixes)?.[1];
  requireThat(list?.split(",").some((x) => [JSON.stringify(sdk), "'" + sdk + "'"].includes(x.trim())) &&
    /return\s+CLI_RUNTIME_EXTERNAL_PREFIXES\.some\(\(prefix\)\s*=>\s*id\.startsWith\(prefix\)\)/.test(prefixes) &&
    /function\s+isExternalCliDependency\([^)]*\)[^{]*\{\s*return\s+isRuntimeExternalCliDependency\(id\)/.test(prefixes) &&
    /import\s*\{[^}]*\bisExternalCliDependency\b[^}]*\}\s*from\s*["']\.\.\/\.\.\/scripts\/lib\/cli-external-packages\.ts["']/.test(build) &&
    /neverBundle:\s*\(id:\s*string\)\s*=>\s*(?:\([^)]*\)\s*\|\|\s*)?isExternalCliDependency\(id\)\s*,/.test(build),
    "server bundler must keep " + sdk + " external");
  for (const file of new Set(["README.md", "NOTICE", "THIRD_PARTY_LICENSES.txt", entry.noticeRef])) {
    const notice = load(file);
    requireThat(notice.includes(sdk) && /non-redistributable local (?:\x60?\.app\x60? )?build notice/i.test(notice),
      "missing local build disclosure in " + file);
  }
  requireThat(!files.some((file) => file.startsWith("patches/") && file.includes("claude-agent-sdk")),
    "patched SDK");
}

export function validateSdkLock(entry, workspace, lock, installed) {
  const optional = Object.keys(installed.optionalDependencies ?? {});
  requireThat(installed.name === sdk && installed.license === "SEE LICENSE IN README.md" &&
    optional.length > 0 && optional.length === entry.strippedOptionalDeps.length &&
    optional.every((name) => entry.strippedOptionalDeps.includes(name)), "SDK metadata drift");
  requireThat(Object.hasOwn(lock.packages, sdk + "@" + installed.version), "installed SDK version is not locked");
  for (const config of [workspace, lock]) {
    requireThat(!Object.keys(config.patchedDependencies ?? {}).some((name) => name === sdk || name.startsWith(sdk + "@")),
      "patched SDK");
    for (const name of optional) {
      requireThat(config.overrides?.[sdk + ">" + name] === "-", "missing platform binary exclusion " + name);
    }
  }
  for (const section of [lock.packages, lock.snapshots]) {
    requireThat(!Object.keys(section).some((id) => id.startsWith(sdk + "-")), "SDK platform binary resolved");
  }
}

// Compare runtime code and license text with the installed package. The app
// packager may omit development files and prune descriptive metadata.
export function validatePackagedSdk(source, packaged) {
  const metadata = (dir) => JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "package.json"), "utf8"));
  const expected = metadata(source);
  const actual = metadata(packaged);
  for (const key of ["name", "version", "license", "main", "exports", "type"]) {
    requireThat(JSON.stringify(expected[key]) === JSON.stringify(actual[key]), "packaged SDK differs in " + key);
  }
  const sources = NodeFS.readdirSync(source).filter((file) => /\.[cm]?js$/.test(file));
  requireThat(sources.includes(expected.main), "SDK entry point is missing");
  for (const file of [...sources, "LICENSE.md"]) {
    const path = NodePath.join(packaged, file);
    requireThat(NodeFS.lstatSync(path).isFile() &&
      NodeFS.readFileSync(path).equals(NodeFS.readFileSync(NodePath.join(source, file))),
      "modified SDK file " + file);
  }
}

export function validateServerChunks(chunks) {
  let external = false;
  let mapped = false;
  for (const [file, contents] of chunks) {
    if (file.endsWith(".map")) {
      const { sources } = JSON.parse(contents);
      requireThat(Array.isArray(sources), "missing bundle sources " + file);
      requireThat(!sources.some((source) => source.includes("/" + sdk + "/")), "bundled SDK in " + file);
      mapped ||= sources.length > 0;
    } else {
      external ||= /\b(?:from\s*|import\s*\(\s*)["']@anthropic-ai\/claude-agent-sdk["']/.test(contents);
    }
  }
  // This build emits source maps only when requested. Inspect all maps when present.
  if (process.env.N8GNULL_SERVER_SOURCEMAP === "1") requireThat(mapped, "missing server source maps");
  requireThat(external, "missing external SDK import in server build");
}

const wordsLicense = "Apache-2.0 AND CC-BY-4.0 AND OFL-1.1 AND Unicode-3.0";

export function validateOfficeNotices(dirs, required, catalog = officeFontCatalog(), load = read) {
  const aggregate = load("THIRD_PARTY_LICENSES.txt").replace(/\r\n/g, "\n");
  for (const [face, { notices }] of catalog) {
    for (const notice of notices) {
      validateFont(face, notice);
      requireThat(aggregate.includes(notice), "missing Office license in third-party notices " + face);
    }
  }
  for (const dir of dirs) {
    const licenseFile = NodePath.posix.join(NodePath.posix.dirname(dir), "third-party-licenses.json");
    const { entries } = JSON.parse(load(licenseFile));
    const renderer = entries.filter((entry) => entry.name === "@pierre/words");
    requireThat(renderer.length === 1 && renderer[0].license === wordsLicense,
      "missing renderer data licenses in " + licenseFile);
    for (const [file, expected] of officeFontFiles(NodePath.resolve(root, dir), catalog)) {
      const path = dir + "/" + file;
      if (!dir.startsWith("release/")) requireThat(required.includes(path), "missing notice requirement " + path);
      requireThat(load(path) === expected, "stale or empty Office notice " + path);
    }
  }
}

export function checkPackageNotices(notices) {
  const identities = new Set(
    Array.from(notices.matchAll(/^([^\s]+@[^\s]+) \[[^\n]+\]\nBundles: /gm), (match) => match[1]),
  );
  return (file, contents) => {
    if (!/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file)) return;
    const { name, version } = JSON.parse(contents);
    requireThat(name && version && identities.has(name + "@" + version), "missing package notice for " + file);
  };
}

export function validateNativeNotices(notices, files) {
  const dylibs = files.filter((file) => file.endsWith(".dylib")).sort();
  const listed = Array.from(notices.matchAll(/^Library: (.+)$/gm), (match) => match[1]).sort();
  requireThat(notices.startsWith("Node.js v26.15.0 — see NODE_LICENSE.txt") &&
    notices.includes("Additional dynamic libraries: " + dylibs.length + "\n") &&
    JSON.stringify(listed) === JSON.stringify(dylibs), "native license inventory differs from app");
}

export function validateNoticeCopies(files, dir, load = read) {
  const names = new Map();
  if (!dir.endsWith("/assets")) {
    for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) names.set(name, name);
  }
  for (const file of files) {
    if (/\.(?:woff2?|ttf|otf)$/i.test(file)) {
      const notice = fontNotice(file);
      names.set(NodePath.basename(notice), notice);
    }
  }
  const normalize = (file) => load(file).replace(/\r\n/g, "\n");
  for (const [name, source] of names) {
    const expected = normalize(source);
    requireThat(expected.trim() && normalize(dir + "/" + name) === expected, "stale or empty notice " + dir + "/" + name);
  }
}

export function validateMetadata(contract, strip, stubs) {
  record(contract, "contract", [
    "$schema", "schemaVersion", "name", "envPrefix", "upstreamRepo", "upstreamUrl",
    "baselineTag", "baselineCommit", "historyMode", "stack", "distributionPolicy", "tagFormat",
    "refPolicy", "securityModules", "commands",
  ]);
  requireThat(contract.schemaVersion === 2 && contract.name === project &&
    contract.envPrefix === project.toUpperCase() && contract.distributionPolicy === "source-only",
    "unexpected product identity, version or distribution policy");
  requireThat(contract.historyMode === "scrubbed-baseline", "invalid historyMode");
  for (const key of ["stack", "baselineTag", "upstreamRepo", "upstreamUrl", "baselineCommit"]) {
    text(contract[key], key);
  }
  requireThat(contract.upstreamRepo === upstream &&
    contract.upstreamUrl === "https://github.com/" + contract.upstreamRepo + ".git" &&
    /^[a-f0-9]{40}$/.test(contract.baselineCommit), "invalid upstream metadata");
  requireThat(contract.tagFormat === "v<upstream>-" + project + ".<n>", "unexpected tag format");
  record(contract.refPolicy, "refPolicy", ["tagRegex", "shaRegex", "allowSha"]);
  requireThat(contract.refPolicy.tagRegex === tagPattern &&
    contract.refPolicy.shaRegex === "^[0-9a-fA-F]{40}$" &&
    contract.refPolicy.allowSha === true, "invalid upstream ref policy");
  strings(contract.securityModules, "securityModules");
  record(contract.commands, "commands", Object.keys(verbs));
  for (const [key, verb] of Object.entries(verbs)) {
    const expected = "just " + verb + (key === "syncUpstream" ? " <ref>" : "");
    requireThat(contract.commands[key] === expected, "invalid command " + key);
  }

  record(strip, "strip manifest", [
    "$schema", "version", "upstreamRepo", "upstreamBaselineTag", "upstreamBaselineCommit",
    "historyMode", "description", "deletePaths", "deleteWorkflowGlobs", "preserveWorkflows",
    "bannedDependencies", "bannedDomains", "bannedPathPatterns", "pinnedBinaryDigests",
    "devOnlyLockfileAllowlist", "allowedWeakCopyleft", "allowedSourceOnlyExternalDeps",
    "allowedOAuthClientIds", "allowedVendorDirs", "requiredDistNotices", "vendoredOverrides",
    "overriddenNoopDependencies", "explicitNetworkActions", "overrides",
  ]);
  requireThat(strip.version === 2 && strip.upstreamRepo === contract.upstreamRepo &&
    strip.upstreamBaselineTag === contract.baselineTag &&
    strip.upstreamBaselineCommit === contract.baselineCommit, "inconsistent upstream baseline");
  requireThat(strip.historyMode === contract.historyMode, "invalid strip historyMode");
  text(strip.description, "strip description");
  for (const key of ["deletePaths", "bannedDomains", "deleteWorkflowGlobs", "preserveWorkflows"]) {
    strings(strip[key], key);
  }
  if (Object.hasOwn(strip, "devOnlyLockfileAllowlist")) {
    strings(strip.devOnlyLockfileAllowlist, "devOnlyLockfileAllowlist", 0);
  }
  if (Object.hasOwn(strip, "allowedVendorDirs")) {
    strings(strip.allowedVendorDirs, "allowedVendorDirs", 0);
    strip.allowedVendorDirs.forEach((entry) => localPath(entry));
  }
  if (Object.hasOwn(strip, "requiredDistNotices")) {
    strings(strip.requiredDistNotices, "requiredDistNotices", 1);
    strip.requiredDistNotices.forEach((entry) => localPath(entry));
  }
  for (const notice of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt", "LICENSE.md", "NOTICE.md",
    "STIXTwoMath-OFL.txt", "Unicode-3.0.txt"]) {
    requireThat(strip.requiredDistNotices?.includes("apps/web/deps/words/dist/" + notice),
      "missing renderer notice requirement " + notice);
  }
  requireThat(strip.allowedWeakCopyleft?.some((entry) => entry.package === "@pierre/words" &&
    entry.scope === "runtime" &&
    entry.license === wordsLicense),
    "missing renderer data registration");
  if (Object.hasOwn(strip, "pinnedBinaryDigests")) {
    record(strip.pinnedBinaryDigests, "pinnedBinaryDigests");
    for (const [rel, sha] of Object.entries(strip.pinnedBinaryDigests)) {
      localPath(rel);
      requireThat(typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha), "invalid digest for " + rel);
    }
  }
  if (Object.hasOwn(strip, "allowedWeakCopyleft")) {
    requireThat(Array.isArray(strip.allowedWeakCopyleft), "invalid allowedWeakCopyleft");
    for (const item of strip.allowedWeakCopyleft) {
      if (typeof item === "string") {
        text(item, "allowedWeakCopyleft");
      } else {
        record(item, "allowedWeakCopyleft item", ["package", "license", "scope", "reason"]);
        text(item.package, "allowedWeakCopyleft.package");
        text(item.license, "allowedWeakCopyleft.license");
        requireThat(["runtime", "optional", "asset"].includes(item.scope), "invalid allowedWeakCopyleft.scope");
        text(item.reason, "allowedWeakCopyleft.reason");
      }
    }
  }
  requireThat(Array.isArray(strip.allowedSourceOnlyExternalDeps) && strip.allowedSourceOnlyExternalDeps.length === 1,
    "expected a single source-only SDK declaration");
  for (const item of strip.allowedSourceOnlyExternalDeps) {
    record(item, "allowedSourceOnlyExternalDeps item", [
      "package", "license", "reason", "externalizedIn", "strippedOptionalDeps", "noticeRef",
    ]);
    text(item.package, "allowedSourceOnlyExternalDeps.package");
    requireThat(item.package === sdk, "unrecognized external SDK");
    text(item.license, "allowedSourceOnlyExternalDeps.license");
    requireThat(
      evaluateSpdxTier3(item.license.replace(/ \(Anthropic Commercial Terms\)$/, "")).status !== "hard-tier3",
      "Tier-3 license cannot be allowlisted in allowedSourceOnlyExternalDeps: " + item.license,
    );
    requireThat(/^SEE LICENSE IN README\.md(?: \(Anthropic Commercial Terms\))?$/.test(item.license),
      "unexpected SDK license");
    text(item.reason, "allowedSourceOnlyExternalDeps.reason");
    strings(item.externalizedIn, "allowedSourceOnlyExternalDeps.externalizedIn", 1);
    requireThat(item.externalizedIn.length === 2 && item.externalizedIn.includes(externalList) &&
      item.externalizedIn.includes(serverBuild), "incorrect SDK build configuration");
    strings(item.strippedOptionalDeps, "allowedSourceOnlyExternalDeps.strippedOptionalDeps");
    requireThat(item.noticeRef === "NOTICE", "incorrect SDK notice");
  }
  if (Object.hasOwn(strip, "allowedOAuthClientIds")) {
    strings(strip.allowedOAuthClientIds, "allowedOAuthClientIds", 0);
    for (const clientId of strip.allowedOAuthClientIds) {
      requireThat(
        !GROUP1_OAUTH_PATTERNS.some(({ pattern }) => pattern.test(clientId)),
        "Group-1 upstream OAuth client ID cannot be allowlisted",
      );
    }
  }
  if (Object.hasOwn(strip, "overriddenNoopDependencies")) {
    record(strip.overriddenNoopDependencies, "overriddenNoopDependencies");
    for (const [name, value] of Object.entries(strip.overriddenNoopDependencies)) {
      text(name, "overriddenNoopDependencies");
      text(value, "overriddenNoopDependencies." + name);
    }
  }
  const deps = strip.bannedDependencies;
  record(deps, "bannedDependencies", ["js"]);
  strings(deps.js, "bannedDependencies.js");
  if (Object.hasOwn(strip, "explicitNetworkActions")) {
    requireThat(Array.isArray(strip.explicitNetworkActions), "expected network action list");
    for (const action of strip.explicitNetworkActions) {
      record(action, "network action", ["path", "url", "trigger", "purpose", "recipient", "necessity"]);
      localPath(action.path);
      text(action.trigger, "trigger");
      text(action.url, "url");
      const url = new URL(action.url);
      requireThat(url.protocol === "https:" && !url.username && !url.password &&
        !url.hash && !action.url.includes("*") && url.href === action.url, "invalid network action URL");
    }
  }
  for (const name of excluded) {
    requireThat(strip.deletePaths.includes(name), "missing delete rule for " + name);
  }
  requireThat(strip.preserveWorkflows.includes(".github/workflows/ci.yml"), "missing CI workflow");

  record(stubs, "stubs", [
    "$schema", "version", "description", "protectedStubs", "preserveUntouched", "themeOverrides",
  ]);
  requireThat(Number.isInteger(stubs.version) && stubs.version >= 1, "invalid stub manifest version");
  text(stubs.description, "stubs description");
  strings(stubs.protectedStubs, "protectedStubs");
  if (Object.hasOwn(stubs, "preserveUntouched")) strings(stubs.preserveUntouched, "preserveUntouched", 0);
  for (const reqDoc of ["AGENTS.md", "README.md", "SECURITY.md", "CONTRIBUTING.md", "LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
    requireThat(stubs.protectedStubs.includes(reqDoc), "required root doc unprotected: " + reqDoc);
  }
  requireThat(Array.isArray(stubs.themeOverrides) && stubs.themeOverrides.length > 0, "missing theme overrides");
  for (const item of stubs.themeOverrides) {
    record(item, "theme override", ["path", "reason", "scope"]);
    localPath(item.path);
    text(item.reason, "theme override reason");
    text(item.scope, "theme override scope");
  }
}

export function validateRecipes(dump) {
  record(dump.recipes, "recipes", Object.values(verbs));
  requireThat(Object.keys(dump.aliases).length === 0 && Object.keys(dump.modules).length === 0,
    "unexpected aliases or modules");
  for (const name of Object.values(verbs)) {
    const recipe = dump.recipes[name];
    requireThat(recipe && !recipe.private, "missing public recipe " + name);
    const params = recipe.parameters;
    const valid = name === "sync-upstream"
      ? params.length === 1 && params[0].name === "ref" && params[0].default === null
      : params.length === 0;
    requireThat(valid, "unexpected parameters for " + name);
  }
  const chain = dump.recipes.check.dependencies.map((dep) => dep.recipe);
  requireThat(chain.join(" ") === "build audit-privacy test-egress", "incomplete check recipe");
}

// Only accept the block layout used by the workflows. Check each checkout
// separately, and resolve the OS matrix inside its own job.
export function validateWorkflow(contents, file) {
  const fail = (ok, why) => requireThat(ok, file + " " + why);
  const lines = contents.split(/\r?\n/).map((line) => line.replace(/(?:^|\s)#.*$/, "").trimEnd()).filter(Boolean);
  const jobs = lines.indexOf("jobs:");
  fail(jobs >= 0 && lines.length > jobs + 1, "missing jobs");
  const runners = new Set(["ubuntu-24.04", "macos-15"]);
  const starts = [];
  for (const [i, line] of lines.entries()) {
    if (i <= jobs) continue;
    if (/^  [A-Za-z_][\w-]*:$/.test(line)) starts.push(i);
    else fail(/^    \S|^     /.test(line), "unsupported jobs layout");
    if (/\buses\s*["']?\s*:/.test(line)) {
      fail(/^      (?:- |  )uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40}$/i.test(line),
        "actions must use full commit SHAs");
      fail(!/uses: actions\/upload-artifact@/i.test(line), "build artifact upload is disabled");
    }
  }
  fail(starts[0] === jobs + 1, "unsupported job declaration");
  for (const [n, start] of starts.entries()) {
    const job = lines.slice(start + 1, starts[n + 1]);
    const platforms = job.filter((line) => /^    runs-on: /.test(line));
    fail(platforms.length === 1, "expected one pinned runner per job");
    const platform = platforms[0].slice("    runs-on: ".length);
    if (platform === "${{ matrix.os }}") {
      const matrix = job.indexOf("      matrix:");
      fail(matrix > 0 && /^        os: \[.+\]$/.test(job[matrix + 1]) &&
        !job.some((line) => /^        include:/.test(line)), "unsupported OS matrix");
      const os = job[matrix + 1].slice("        os: [".length, -1).split(",");
      fail(os.every((item) => runners.has(item.trim())), "unpinned OS matrix");
    } else {
      fail(runners.has(platform), "unpinned runner");
    }
    const steps = job.indexOf("    steps:");
    fail(steps >= 0, "missing steps");
    let checkouts = 0;
    for (let i = steps + 1; i < job.length; i++) {
      if (!/uses: actions\/checkout@/i.test(job[i])) continue;
      checkouts++;
      const block = [];
      for (let j = i + 1; j < job.length && job[j].startsWith("        "); j++) block.push(job[j]);
      const withIndex = block.indexOf("        with:");
      const flag = block.indexOf("          persist-credentials: false");
      fail(withIndex >= 0 && flag > withIndex &&
        block.slice(withIndex + 1, flag).every((line) => line.startsWith("          ")),
        "checkout must disable credential persistence");
    }
    fail(checkouts > 0, "missing checkout step");
  }
}

export function validateFiles(files, strip) {
  requireThat(files.includes("AGENTS.md"), "root instructions missing from checkout");
  for (const file of files) {
    if (binaryExtension.test(file)) {
      requireThat(Object.hasOwn(strip.pinnedBinaryDigests ?? {}, file), "unpinned binary " + file);
    }
    if (file !== "AGENTS.md") {
      requireThat(!/(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(file), "unexpected instruction file " + file);
    }
    requireThat(!/(?:^|\/)\.(?:agents|claude|cursor|cursorrules|codex|opencode|gemini|vscode|zed)(?:\/|$)/i.test(file),
      "unexpected editor configuration " + file);
    requireThat(!file.startsWith(".github/") || strip.preserveWorkflows.includes(file),
      "unlisted .github file " + file);
  }
}

export function inspectRepository() {
  const contract = JSON.parse(read("gnull-contract.json"));
  const strip = JSON.parse(read("strip-manifest.json"));
  const stubs = JSON.parse(read("fork-stubs-manifest.json"));
  validateMetadata(contract, strip, stubs);
  for (const entry of strip.deletePaths) {
    const name = localPath(entry);
    requireThat(!NodeFS.lstatSync(NodePath.join(root, name), { throwIfNoEntry: false }), "path still present " + name);
  }
  for (const entry of [...stubs.protectedStubs, ...(stubs.preserveUntouched ?? [])]) sourcePath(entry, true);
  for (const file of contract.securityModules) sourcePath(file);
  for (const item of stubs.themeOverrides) sourcePath(item.path);
  for (const item of strip.explicitNetworkActions ?? []) sourcePath(item.path);
  for (const dir of strip.allowedVendorDirs ?? []) sourcePath(dir, true);
  for (const item of strip.allowedSourceOnlyExternalDeps ?? []) {
    for (const rel of item.externalizedIn) sourcePath(rel);
    sourcePath(item.noticeRef);
  }
  for (const file of strip.preserveWorkflows) {
    requireThat(/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file) &&
      !/\/release\.ya?ml$/i.test(file), "invalid workflow path");
    validateWorkflow(read(file), file);
  }
  const options = { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
  const names = NodeChildProcess.execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], options);
  const files = names.split("\0").filter((file) =>
    file && NodeFS.lstatSync(NodePath.join(root, file), { throwIfNoEntry: false }));
  validateFiles(files, strip);
  validateSdkSources(strip.allowedSourceOnlyExternalDeps[0], files);
  const notices = new Set(["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]);
  for (const file of files) {
    if (fontNotice(file) !== file) {
      const notice = fontNotice(file);
      requireThat(files.includes(notice), "missing adjacent font notice " + notice);
      validateFont(notice, read(notice));
      notices.add(NodePath.basename(notice));
      for (const dir of ["apps/server/dist/client/assets", "apps/web/dist/assets"]) {
        requireThat(strip.requiredDistNotices?.includes(dir + "/" + NodePath.basename(notice)),
          "missing adjacent asset notice requirement " + dir);
      }
    }
  }
  for (const dir of ["apps/server/dist", "apps/web/dist"]) {
    for (const notice of notices) {
      requireThat(strip.requiredDistNotices?.includes(dir + "/" + notice), "missing notice requirement " + dir + "/" + notice);
    }
  }
  for (const file of NodeFS.readdirSync(NodePath.join(root, ".github/workflows"))) {
    requireThat(strip.preserveWorkflows.includes(".github/workflows/" + file), "unlisted workflow " + file);
  }
  sourcePath("Justfile");
  validateRecipes(JSON.parse(NodeChildProcess.execFileSync("just", ["--dump", "--dump-format", "json"], options)));
  console.log("Repository metadata, recipes and workflows checked (" + files.length + " paths).");
  return { contract, strip, stubs, files };
}

if (process.argv[1] && NodePath.resolve(process.argv[1]) === import.meta.filename) inspectRepository();

// Resolve the installed runtime graph separately from test and build dependencies.
function isDevelopmentPackage(name, patterns) {
  for (const pattern of patterns) {
    if (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern) return true;
  }
  return false;
}

export function checkLock(lock, banned, development, projects) {
  requireThat(lock.lockfileVersion === "9.0", "expected pnpm lockfile version 9");
  for (const section of ["importers", "packages", "snapshots"]) {
    record(lock[section], section);
    requireThat(Object.keys(lock[section]).length, "empty " + section);
  }
  for (const name of projects) record(lock.importers[name], "locked project " + name);
  for (const section of ["packages", "snapshots"]) {
    for (const id of Object.keys(lock[section])) {
      const name = /^((?:@[^/]+\/)?[^@]+)@/.exec(id)?.[1];
      requireThat(name && !blockedPackage.test(name),
        "disallowed lockfile package " + id);
      requireThat(name && (!banned.has(name) || development.has(name)), "banned or invalid resolution " + id);
    }
  }
  const queue = Object.values(lock.importers);
  const visited = new Set();
  for (const node of queue) {
    for (const section of ["dependencies", "optionalDependencies"]) {
      if (!Object.hasOwn(node, section)) continue;
      record(node[section], section);
      for (const [alias, item] of Object.entries(node[section])) {
        const version = typeof item === "string" ? item : item.version;
        text(version, "locked version of " + alias);
        if (version.startsWith("link:")) continue; // Each linked project is already a root.
        const id = /^(@[^/]+\/)?[^@()]+@/.test(version) ? version : alias + "@" + version;
        const name = /^((?:@[^/]+\/)?[^@]+)@/.exec(id)?.[1];
        requireThat(!banned.has(name) && !banned.has(alias) && !isDevelopmentPackage(name, development) &&
          !isDevelopmentPackage(alias, development), "banned runtime dependency " + alias);
        if (visited.has(id)) continue;
        visited.add(id);
        const snapshot = lock.snapshots[id];
        record(snapshot, "missing lock snapshot " + id);
        queue.push(snapshot);
      }
    }
  }
  return visited.size;
}

// Only the complete quoted URL in the declared source may be treated as an explicit action.
export function maskActions(source, rel, actions, compiled = false) {
  for (const { path: owner, url } of actions) {
    if (!compiled && owner !== rel) continue;
    if (compiled) {
      // The bundler folds the two install URL constants into template literals.
      const installer = owner.endsWith("/antigravityCliRelease.ts");
      if (!installer && owner !== "apps/server/src/usage/cliproxyApi.ts") continue;
      const chunk = installer ? /\/server-[\w-]+\.mjs$/ : /\/cliproxyApi-[\w-]+\.mjs$/;
      if (!chunk.test(rel)) continue;
      if (installer) {
        const suffix = url.endsWith("/manifests") ? /\/\$\{[\w$]+\}\.json\x60/ : /\/\$\{[\w$]+\.version\}-\x60/;
        const start = source.indexOf("\x60" + url);
        if (start >= 0 && source.slice(start + url.length + 1).search(suffix) === 0) {
          source = source.slice(0, start) + source.slice(start + url.length + 1);
        }
        continue;
      }
    }
    for (const quote of ["'", '"', "\x60"]) {
      const token = quote + url + quote;
      source = source.replace(token, quote + quote);
    }
  }
  return source;
}


// Keep line numbers stable when excluding palettes used exclusively by optional themes.
export function defaultColors(file, source, css) {
  const blank = (value) => value.replace(/[^\n]/g, " ");
  if (file === "apps/web/index.html") {
    return source.replace(/const BUILT_IN_THEME_PALETTES = \{[\s\S]*?\n\s*\};/, blank);
  }
  if (file === "apps/web/src/themePalette.ts") {
    requireThat(/export function createVividThemeColors\([^]*?\.\.\.standardStatusColors\(canvasRgb\)/.test(source),
      "missing custom palette generator");
    return source.replace(/const STANDARD_STATUS_COLORS = \{[\s\S]*?\n\} as const;/, blank)
      .replace(/literal CSS color such as oklch\([\d. ]+\)/g, blank);
  }
  if (file.endsWith("/recordingCompositor.ts")) {
    return source.replace(/this\.theme\.monochrome \? this\.theme\.primary : "rgba?\([\d., ]+\)"/g, blank);
  }
  if (file.endsWith("/ThreadTerminalDrawer.tsx")) {
    requireThat(/if \(isMonochromeTheme\(\)\) \{[^}]*?palette: MONOCHROME_TERMINAL_PALETTES\[/.test(source),
      "terminal must select the monochrome palette");
    return source.replace(/const TERMINAL_PALETTES = \{[\s\S]*?\n\};/, blank)
      .replace(/const fallbackBackground = isDark \? [\s\S]*?palette: TERMINAL_PALETTES\[/, blank);
  }
  if (file.endsWith("/ghostty/renderer.ts")) {
    requireThat(/const selectionBackground = monochrome\s*\? isDarkGround\s*\? "#ffffff"\s*: "#000000"\s*:\s*\(options\.selectionBackground \?\? DEFAULT_SELECTION_BACKGROUND\)/.test(source),
      "missing monochrome selection inversion");
    return source.replace(/const DEFAULT_SELECTION_BACKGROUND = "[^"]+";/, blank);
  }
  if (file.endsWith("/ThemeWireframe.tsx")) {
    requireThat(source.includes("data-theme-preview") &&
      /\[data-theme-preview\][^{]*\{[^}]*filter:\s*grayscale\(1\)/.test(css),
      "missing grayscale treatment for theme previews");
    return source.replace(/row === 0 \? "#[\da-f]+" : row === 1 \? colors\.messageAction : "#[\da-f]+"/gi, blank);
  }
  if (file === "apps/desktop/macos/n8gnull-hardening.m") {
    requireThat(/if\s*\(monochrome\)\s*\{\s*window\.hasShadow\s*=\s*NO;/.test(source),
      "missing monochrome shadowless window chrome");
    return source.replace(/\}\s*else\s*\{\s*window\.hasShadow\s*=\s*YES;[\s\S]*?\n  \}/, blank);
  }
  if (file.endsWith("/office/sheet-paint.ts")) {
    requireThat(/isMonochromeTheme\(\)\s*\?\s*colours\.monochromeSelection\s*:\s*colours\.selection/.test(source),
      "spreadsheet selection must use neutral monochrome tint when default theme is active");
    return source.replace(/selection:\s*"rgba\(33,\s*115,\s*70,\s*0\.12\)"/, blank);
  }
  if (file === "apps/web/src/threadNotifications.ts") {
    requireThat(/isMonochromeTheme\(\)\s*\?\s*"#000000"\s*:\s*"#[\da-f]+"/i.test(source),
      "notification badge must use pure monochrome fill under default theme");
    return source.replace(/isMonochromeTheme\(\)\s*\?\s*"#000000"\s*:\s*"#[\da-f]+"/i, blank);
  }
  if (file === "apps/web/src/pierre-icons.ts") {
    requireThat(/--gnull-file-icon-color:\s*light-dark\(#525252,\s*#b0b0b0\)/.test(css) &&
      source.includes("var(--gnull-file-icon-color,"),
      "file icons must derive monochrome color from --gnull-file-icon-color");
    return source.replace(/var\(--gnull-file-icon-color,\s*light-dark\([^)]+\)\)/g, blank);
  }
  if (file === "apps/web/src/components/Icons.tsx") {
    requireThat(source.includes("data-chrome-icon") &&
      /\[data-chrome-icon\][\s\S]*?filter:\s*grayscale\(1\)/.test(css),
      "multi-tone chrome SVGs must carry data-chrome-icon for monochrome grayscale");
    return source
      .replace(/<svg\b[^>]*\bdata-chrome-icon\b[\s\S]*?<\/svg>/g, blank);
  }
  if (file === "apps/web/src/components/JetBrainsIcons.tsx") {
    const svgTags = [...source.matchAll(/<svg\b[^>]*>/g)];
    requireThat(
      svgTags.length > 0 &&
      svgTags.every((match) => /\bdata-chrome-icon\b/.test(match[0])) &&
      /\[data-chrome-icon\][\s\S]*?filter:\s*grayscale\(1\)/.test(css),
      "every JetBrains IDE SVG must carry data-chrome-icon for monochrome grayscale");
    return source
      .replace(/<svg\b[^>]*\bdata-chrome-icon\b[\s\S]*?<\/svg>/g, blank);
  }
  if (file === "apps/web/src/projectIconColors.ts") {
    requireThat(/\[data-project-icon-color\][\s\S]*?filter:\s*grayscale\(1\)/.test(css),
      "project icon colors must be grayscaled via [data-project-icon-color] under monochrome");
    return source;
  }
  return source;
}

// Accept complete identifiers, never a permissive substring of an unknown expression.
const permissive = new Set((
  "MIT MIT-0 Apache-2.0 BSD-1-Clause BSD-2-Clause BSD-3-Clause ISC Zlib 0BSD Unlicense CC0-1.0 " +
  "BlueOak-1.0.0 Unicode-3.0 CDLA-Permissive-2.0 Python-2.0 PSF-2.0 BSL-1.0 NCSA Artistic-2.0 " +
  "HPND WTFPL PostgreSQL bzip2-1.0.6 libpng-2.0"
).toLowerCase().split(" "));
const needsNotice = new Set((
  "MPL-2.0 LGPL-2.1-only LGPL-2.1-or-later LGPL-3.0-only LGPL-3.0-or-later " +
  "OFL-1.1 CC-BY-3.0 CC-BY-4.0 CC-BY-SA-4.0 EPL-2.0"
).toLowerCase().split(" "));

function classifySpdxClause(raw) {
  const token = raw.trim();
  const id = token.toLowerCase();
  if (permissive.has(id) || token === "Apache-2.0 WITH LLVM-exception") {
    return { status: "ok", token };
  }
  if (needsNotice.has(id)) return { status: "ok", token, requiresNotice: true };
  if (token === "SEE LICENSE IN README.md") return { status: "source-only-exception", token };
  return { status: "hard-tier3", token };
}

function severity(verdict) {
  if (verdict.status === "hard-tier3") return 3;
  if (verdict.status === "source-only-exception") return 2;
  return verdict.requiresNotice ? 1 : 0;
}

/**
 * Recursive-descent SPDX license expression evaluator for Tier-3 enforcement.
 * Honors `OR` (least restrictive branch), `AND` (most restrictive branch),
 * `WITH` exceptions (e.g., `Commons-Clause`), and nested parentheses.
 */
export function evaluateSpdxTier3(expr) {
  if (typeof expr !== "string" || !expr.trim()) return { status: "hard-tier3", token: "" };
  const tokens = [];
  let i = 0;
  const s = expr.trim();
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++;
      continue;
    }
    if (s[i] === "(" || s[i] === ")") {
      tokens.push({ type: s[i], value: s[i] });
      i++;
      continue;
    }
    const rest = s.slice(i);
    const opMatch = /^(AND|OR)(?=\s|\(|\)|$)/.exec(rest);
    if (opMatch) {
      tokens.push({ type: opMatch[1], value: opMatch[1] });
      i += opMatch[1].length;
      continue;
    }
    let start = i;
    while (i < s.length && s[i] !== "(" && s[i] !== ")") {
      if (/\s/.test(s[i])) {
        const afterWs = s.slice(i).replace(/^\s+/, "");
        if (/^(?:AND|OR)(?=\s|\(|\)|$)/.test(afterWs)) break;
      }
      i++;
    }
    const word = s.slice(start, i).trim();
    if (word) tokens.push({ type: "CLAUSE", value: word });
  }
  if (tokens.length === 0) return { status: "hard-tier3", token: s };

  const failClosed = (token) => ({ status: "hard-tier3", token: token || s });
  let pos = 0;
  let malformed = false;
  const peek = () => tokens[pos];
  const parsePrimary = () => {
    const tok = peek();
    if (!tok) {
      malformed = true;
      return failClosed("unexpected EOF");
    }
    if (tok.type === "(") {
      pos++;
      if (!peek() || peek().type === ")") {
        malformed = true;
        return failClosed("empty parentheses");
      }
      const inner = parseOr();
      if (peek()?.type === ")") {
        pos++;
      } else {
        malformed = true;
        return failClosed("unclosed parenthesis");
      }
      return inner;
    }
    if (tok.type === "CLAUSE") {
      pos++;
      return classifySpdxClause(tok.value);
    }
    malformed = true;
    pos++;
    return failClosed(tok.value);
  };
  const parseAnd = () => {
    let acc = parsePrimary();
    while (peek()?.type === "AND") {
      pos++;
      const rhs = parsePrimary();
      if (severity(rhs) > severity(acc)) acc = rhs;
    }
    return acc;
  };
  const parseOr = () => {
    let acc = parseAnd();
    while (peek()?.type === "OR") {
      pos++;
      const rhs = parseAnd();
      if (severity(rhs) < severity(acc)) acc = rhs;
    }
    return acc;
  };
  const result = parseOr();
  if (malformed || pos !== tokens.length) {
    return failClosed(result.status === "hard-tier3" ? result.token : s);
  }
  return result;
}

function extractPackageLicense(pkg) {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license && typeof pkg.license === "object" && typeof pkg.license.type === "string") {
    return pkg.license.type === "MIT/X11" ? "MIT" : pkg.license.type;
  }
  const legacy = Array.isArray(pkg.license) ? pkg.license : pkg.licenses;
  if (Array.isArray(legacy)) {
    const parts = legacy
      .map((item) => (typeof item === "string" ? item : item?.type))
      .filter((v) => typeof v === "string" && v.trim());
    if (parts.length !== legacy.length) return "NOASSERTION";
    if (parts.length > 0) return "(" + parts.map((part) => part === "Apache2" ? "Apache-2.0" : part).join(" AND ") + ")";
  }
  return "";
}

/**
 * Inspects installed `node_modules` package.json license fields, workspace package.json
 * manifests, and local Cargo.toml manifests for Tier-3 licenses.
 */
export function auditInstalledPackageLicenses(repoRoot, strip, files = []) {
  const violations = [];
  const allowedSourceOnly = new Set(
    (strip.allowedSourceOnlyExternalDeps ?? []).map((item) => item.package),
  );
  const registered = new Set((strip.allowedWeakCopyleft ?? []).map((item) => item.package));
  const development = new Set(strip.devOnlyLockfileAllowlist ?? []);
  const inspected = new Set();
  const checkout = new Set(files);

  const inspectManifest = (pkgName, version, licenseExpr, relFile) => {
    if (blockedPackage.test(pkgName)) {
      violations.push({ rule: "disallowed-package", file: relFile, detail: "Disallowed package " + pkgName });
      return;
    }
    if (!licenseExpr) return;
    const key = `${pkgName}@${version}`;
    const identity = key + ":" + licenseExpr;
    if (inspected.has(identity)) return;
    inspected.add(identity);
    const verdict = evaluateSpdxTier3(licenseExpr);
    if (verdict.status === "hard-tier3") {
      violations.push({
        rule: "tier3-license",
        file: relFile,
        detail: `Disallowed or unknown license "${licenseExpr}" (token: ${verdict.token}) on ${key}`,
      });
    } else if (verdict.requiresNotice && !registered.has(pkgName) && !isDevelopmentPackage(pkgName, development)) {
      violations.push({ rule: "missing-license-registration", file: relFile, detail: "Missing license registration for " + key });
    } else if (verdict.status === "source-only-exception" && !allowedSourceOnly.has(pkgName)) {
      violations.push({
        rule: "tier3-license",
        file: relFile,
        detail: `Unapproved non-OSI/custom license "${licenseExpr}" on ${key} (not listed in allowedSourceOnlyExternalDeps)`,
      });
    }
  };

  const inspectPackageDir = (dir) => {
    const pkgPath = NodePath.join(dir, "package.json");
    if (!NodeFS.existsSync(pkgPath)) return;
    try {
      const pkg = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8"));
      if (typeof pkg.name !== "string") return;
      let licenseExpr = extractPackageLicense(pkg);
      // Some old releases omit license metadata. Check the shipped text or
      // an attribution for this exact version before accepting such a release.
      if (!licenseExpr && !checkout.has(NodePath.relative(repoRoot, NodeFS.realpathSync(pkgPath)))) {
        const path = NodePath.join(dir, "LICENSE");
        const license = NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : "";
        const notices = NodePath.join(repoRoot, "THIRD_PARTY_LICENSES.txt");
        const prefix = pkg.name + "@" + pkg.version + " [";
        const line = NodeFS.existsSync(notices) && NodeFS.readFileSync(notices, "utf8")
          .split("\n").find((value) => value.startsWith(prefix) && value.endsWith("]"));
        if (/^MIT License\s/i.test(license) && license.includes("Permission is hereby granted")) licenseExpr = "MIT";
        else if (/^\s*Apache License\s+Version 2\.0, January 2004/.test(license)) licenseExpr = "Apache-2.0";
        else licenseExpr = line ? line.slice(prefix.length, -1) : "NOASSERTION";
      }
      inspectManifest(
        pkg.name,
        String(pkg.version ?? "0.0.0"),
        licenseExpr,
        NodePath.relative(repoRoot, pkgPath),
      );
    } catch {
      violations.push({ rule: "invalid-package", file: NodePath.relative(repoRoot, pkgPath), detail: "Invalid installed manifest" });
    }
  };

  const pnpmStore = NodePath.join(repoRoot, "node_modules", ".pnpm");
  if (NodeFS.existsSync(pnpmStore)) {
    for (const storeEntry of NodeFS.readdirSync(pnpmStore)) {
      const nmDir = NodePath.join(pnpmStore, storeEntry, "node_modules");
      if (!NodeFS.existsSync(nmDir)) continue;
      for (const entry of NodeFS.readdirSync(nmDir)) {
        if (entry.startsWith(".")) continue;
        const full = NodePath.join(nmDir, entry);
        if (entry.startsWith("@")) {
          if (!NodeFS.statSync(full, { throwIfNoEntry: false })?.isDirectory()) continue;
          for (const sub of NodeFS.readdirSync(full)) {
            inspectPackageDir(NodePath.join(full, sub));
          }
        } else {
          inspectPackageDir(full);
        }
      }
    }
  } else {
    const topNm = NodePath.join(repoRoot, "node_modules");
    if (NodeFS.existsSync(topNm)) {
      for (const entry of NodeFS.readdirSync(topNm)) {
        if (entry.startsWith(".")) continue;
        const full = NodePath.join(topNm, entry);
        if (entry.startsWith("@")) {
          if (!NodeFS.statSync(full, { throwIfNoEntry: false })?.isDirectory()) continue;
          for (const sub of NodeFS.readdirSync(full)) {
            inspectPackageDir(NodePath.join(full, sub));
          }
        } else {
          inspectPackageDir(full);
        }
      }
    }
  }

  for (const rel of files) {
    if (NodePath.basename(rel) === "package.json") {
      try {
        const pkg = JSON.parse(NodeFS.readFileSync(NodePath.join(repoRoot, rel), "utf8"));
        const licenseExpr = extractPackageLicense(pkg);
        inspectManifest(String(pkg.name ?? rel), String(pkg.version ?? "0.0.0"), licenseExpr, rel);
      } catch {
        // Handled by checkDependencies().
      }
    } else if (NodePath.basename(rel) === "Cargo.toml") {
      const raw = NodeFS.readFileSync(NodePath.join(repoRoot, rel), "utf8");
      const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(raw);
      const versionMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(raw);
      const licMatch = /^\s*license\s*=\s*"([^"]+)"/m.exec(raw);
      if (licMatch?.[1]) {
        inspectManifest(
          nameMatch?.[1] ?? rel,
          versionMatch?.[1] ?? "0.0.0",
          licMatch[1],
          rel,
        );
      }
    }
  }

  return { inspectedCount: inspected.size, violations };
}

const GROUP1_OAUTH_PATTERNS = [
  {
    pattern: /\b\d{10,14}-[a-z0-9]{20,40}\.apps\.googleusercontent\.com\b/i,
    label: "Group-1 upstream Google OAuth client ID",
  },
  {
    pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/,
    label: "Group-1 upstream Google OAuth client secret",
  },
  {
    pattern: /\b(?:Iv1\.[0-9a-f]{16}|Ov23li[A-Za-z0-9]{14})\b/,
    label: "Group-1 upstream GitHub OAuth/App client ID",
  },
  {
    pattern: /\b(?:GitHubCopilotChat|vscode-chat)\//,
    label: "Group-1 spoofed third-party client header",
  },
];

const EMBEDDED_OAUTH_CLIENT_ID_PATTERNS = [
  /\b((?:app_[A-Za-z0-9]{16,}|oaiapp_[A-Za-z0-9_-]{8,}|oauthapp_[A-Za-z0-9_-]{8,}))\b/g,
  /(?:OAUTH_CLIENT_ID|client_id|clientId)\s*[:=]\s*["']([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']/gi,
];

/**
 * Scans source text for Group-1 upstream OAuth client IDs (always blocked) and
 * embedded third-party OAuth client IDs (allowed only when explicitly listed in
 * `strip.allowedOAuthClientIds`).
 */
export function auditOAuthClientIds(source, allowedOAuthClientIds = []) {
  const allowed = new Set(allowedOAuthClientIds);
  const violations = [];
  for (const { pattern, label } of GROUP1_OAUTH_PATTERNS) {
    const match = pattern.exec(source);
    if (match) {
      violations.push({
        rule: "legal-oauth-group1",
        detail: label,
      });
    }
  }
  for (const re of EMBEDDED_OAUTH_CLIENT_ID_PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source)) !== null) {
      const clientId = match[1];
      if (!clientId || allowed.has(clientId)) continue;
      violations.push({
        rule: "legal-oauth-client-id",
        detail: "Embedded OAuth client ID is missing from allowedOAuthClientIds",
      });
    }
  }
  return violations;
}
