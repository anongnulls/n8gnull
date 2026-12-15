// Read and validate repository data without loading any workflow or project code.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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

export function validateMetadata(contract, strip, stubs) {
  record(contract, "contract", [
    "$schema", "schemaVersion", "name", "envPrefix", "upstreamRepo", "upstreamUrl",
    "baselineTag", "baselineCommit", "historyMode", "stack", "distributionPolicy", "tagFormat",
    "refPolicy", "securityModules", "commands",
  ]);
  requireThat(contract.schemaVersion === 2 && contract.name === project &&
    contract.envPrefix === project.toUpperCase() && contract.distributionPolicy === "source-only",
    "unexpected product identity, version or distribution policy");
  if (Object.hasOwn(contract, "historyMode")) {
    requireThat(contract.historyMode === "scrubbed-baseline" || contract.historyMode === "upstream-ancestry",
      "invalid historyMode");
  }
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
  if (Object.hasOwn(strip, "historyMode")) {
    requireThat(strip.historyMode === "scrubbed-baseline" || strip.historyMode === "upstream-ancestry",
      "invalid strip historyMode");
    if (Object.hasOwn(contract, "historyMode")) {
      requireThat(strip.historyMode === contract.historyMode, "inconsistent historyMode");
    }
  }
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
  if (Object.hasOwn(strip, "allowedSourceOnlyExternalDeps")) {
    requireThat(Array.isArray(strip.allowedSourceOnlyExternalDeps), "invalid allowedSourceOnlyExternalDeps");
    for (const item of strip.allowedSourceOnlyExternalDeps) {
      record(item, "allowedSourceOnlyExternalDeps item", [
        "package", "license", "reason", "externalizedIn", "strippedOptionalDeps", "noticeRef",
      ]);
      text(item.package, "allowedSourceOnlyExternalDeps.package");
      requireThat(!/[*\s]/.test(item.package), "wildcard forbidden in allowedSourceOnlyExternalDeps.package");
      text(item.license, "allowedSourceOnlyExternalDeps.license");
      text(item.reason, "allowedSourceOnlyExternalDeps.reason");
      strings(item.externalizedIn, "allowedSourceOnlyExternalDeps.externalizedIn", 1);
      item.externalizedIn.forEach((p) => localPath(p));
      strings(item.strippedOptionalDeps, "allowedSourceOnlyExternalDeps.strippedOptionalDeps", 0);
      localPath(item.noticeRef);
    }
  }
  if (Object.hasOwn(strip, "allowedOAuthClientIds")) {
    requireThat(Array.isArray(strip.allowedOAuthClientIds), "invalid allowedOAuthClientIds");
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
        requireThat(!banned.has(name) && !banned.has(alias), "banned runtime dependency " + alias);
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
      const chunk = installer ? /\/server-[\w-]+\.mjs$/ : /\/runtimeLayer-[\w-]+\.mjs$/;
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
