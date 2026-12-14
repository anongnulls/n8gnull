#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
/** Zero-dependency CycloneDX 1.5 SBOM generator (production graph, purls, SPDX licenses, hashes, bundled runtimes). */

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");

type ArtifactKind = "server" | "desktop";
type TargetTriple = "darwin-arm64" | "linux-x64" | "linux-arm64";

interface TargetPlatform {
  readonly os: "darwin" | "linux";
  readonly cpu: "arm64" | "x64";
  readonly libc: "glibc" | null;
}

const TARGET_PLATFORMS: Record<TargetTriple, TargetPlatform> = {
  "darwin-arm64": { os: "darwin", cpu: "arm64", libc: null },
  "linux-x64": { os: "linux", cpu: "x64", libc: "glibc" },
  "linux-arm64": { os: "linux", cpu: "arm64", libc: "glibc" },
};

interface CliArgs {
  readonly kind: ArtifactKind;
  readonly target: TargetTriple;
  readonly tag: string;
  readonly output: string;
  readonly stagedNodeModules?: string;
  readonly appDir?: string;
  readonly disableBrowserImport: boolean;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let kind: string | undefined;
  let target: string | undefined;
  let tag = process.env.TAG || process.env.GITHUB_REF_NAME || "dev";
  let output: string | undefined;
  let stagedNodeModules: string | undefined;
  let appDir: string | undefined;
  let disableBrowserImport = process.env.N8GNULL_DISABLE_BROWSER_IMPORT === "1";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--kind") kind = argv[++i];
    else if (arg === "--target") target = argv[++i];
    else if (arg === "--tag") tag = argv[++i] ?? tag;
    else if (arg === "--output") output = argv[++i];
    else if (arg === "--staged-node-modules") stagedNodeModules = argv[++i];
    else if (arg === "--app-dir") appDir = argv[++i];
    else if (arg === "--disable-browser-import") disableBrowserImport = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/generate-sbom.ts --kind <server|desktop> --target <darwin-arm64|linux-x64|linux-arm64> --tag <tag> --output <path> [--staged-node-modules <dir>] [--app-dir <dir>] [--disable-browser-import]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (kind !== "server" && kind !== "desktop") {
    throw new Error(`--kind must be "server" or "desktop" (got ${String(kind)})`);
  }
  if (target !== "darwin-arm64" && target !== "linux-x64" && target !== "linux-arm64") {
    throw new Error(
      `--target must be darwin-arm64, linux-x64, or linux-arm64 (got ${String(target)})`,
    );
  }
  if (!output) {
    throw new Error("--output <path> is required");
  }

  return {
    kind,
    target,
    tag,
    output: NodePath.resolve(output),
    ...(stagedNodeModules ? { stagedNodeModules: NodePath.resolve(stagedNodeModules) } : {}),
    ...(appDir ? { appDir: NodePath.resolve(appDir) } : {}),
    disableBrowserImport,
  };
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseInlineYamlArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner.split(",").map((part) => unquoteYaml(part));
}

function matchesPlatformList(
  allowed: readonly string[] | undefined,
  actual: string | null,
): boolean {
  if (!allowed || allowed.length === 0) return true;
  const positives = allowed.filter((v) => !v.startsWith("!"));
  const negatives = allowed.filter((v) => v.startsWith("!")).map((v) => v.slice(1));
  if (actual !== null && negatives.includes(actual)) return false;
  if (positives.length > 0) {
    return actual !== null && positives.includes(actual);
  }
  return true;
}

function parsePackageKey(key: string): { readonly name: string; readonly version: string } | null {
  const clean = key.replace(/\([^)]*\).*$/, "");
  const atIdx = clean.startsWith("@") ? clean.indexOf("@", 1) : clean.indexOf("@");
  if (atIdx <= 0) return null;
  const name = clean.slice(0, atIdx);
  const version = clean.slice(atIdx + 1);
  if (!name || !version) return null;
  return { name, version };
}

function normalizeSnapshotRef(depName: string, rawVersion: string): string | null {
  const v = unquoteYaml(rawVersion);
  if (!v || v === "-" || v.startsWith("link:") || v.startsWith("file:")) return null;
  if (v.startsWith("npm:")) {
    return v.slice(4);
  }
  // Sometimes pnpm encodes alias as "@scope/pkg@1.2.3(...)" directly in version
  const parsed = parsePackageKey(v);
  if (parsed && (v.startsWith("@") || /^[a-z0-9._-]+@\d/.test(v))) {
    return v;
  }
  return `${depName}@${v}`;
}

interface PackageMeta {
  readonly key: string;
  readonly name: string;
  readonly version: string;
  readonly sha512Hex?: string;
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly libc?: readonly string[];
}

interface ImporterDeps {
  readonly dependencies: Record<string, string>;
  readonly optionalDependencies: Record<string, string>;
}

interface ParsedLockfile {
  readonly importers: Map<string, ImporterDeps>;
  readonly packages: Map<string, PackageMeta>;
  readonly snapshots: Map<string, Map<string, string>>;
}

function integrityToSha512Hex(integrity: string): string | undefined {
  const match = /^sha512-([A-Za-z0-9+/=]+)$/.exec(integrity.trim());
  if (!match) return undefined;
  return Buffer.from(match[1]!, "base64").toString("hex");
}

function parsePnpmLockDocument2(lockPath: string): ParsedLockfile {
  const raw = NodeFS.readFileSync(lockPath, "utf8");
  const docs = raw.split(/^---\r?\n/m).filter((d) => d.trim().length > 0);
  const doc =
    docs.find(
      (d) => /^importers:/m.test(d) && /^snapshots:/m.test(d) && d.includes("apps/server:"),
    ) ??
    docs[docs.length - 1] ??
    "";

  const importers = new Map<string, ImporterDeps>();
  const packages = new Map<string, PackageMeta>();
  const snapshots = new Map<string, Map<string, string>>();

  type Section = "none" | "importers" | "packages" | "snapshots";
  let section: Section = "none";

  let curImporter: string | null = null;
  let curImporterGroup: "dependencies" | "optionalDependencies" | "other" = "other";
  let curImporterPkg: string | null = null;

  let curPkgKey: string | null = null;
  let curPkgMeta: {
    name: string;
    version: string;
    sha512Hex?: string;
    os?: string[];
    cpu?: string[];
    libc?: string[];
  } | null = null;

  let curSnapKey: string | null = null;
  let curSnapGroup: "dependencies" | "optionalDependencies" | "other" = "other";

  const flushPkg = () => {
    if (curPkgKey && curPkgMeta) {
      packages.set(curPkgKey, { key: curPkgKey, ...curPkgMeta });
    }
    curPkgKey = null;
    curPkgMeta = null;
  };

  for (const rawLine of doc.split(/\r?\n/)) {
    if (!rawLine || rawLine.trim().startsWith("#")) continue;

    // Top-level key (0 indent)
    if (!rawLine.startsWith(" ")) {
      flushPkg();
      curImporter = null;
      curSnapKey = null;
      if (rawLine === "importers:") section = "importers";
      else if (rawLine === "packages:") section = "packages";
      else if (rawLine === "snapshots:") section = "snapshots";
      else section = "none";
      continue;
    }

    if (section === "importers") {
      const m2 = /^  ([^ ].*?):\s*$/.exec(rawLine);
      if (m2) {
        curImporter = unquoteYaml(m2[1]!);
        if (!importers.has(curImporter)) {
          importers.set(curImporter, { dependencies: {}, optionalDependencies: {} });
        }
        curImporterGroup = "other";
        curImporterPkg = null;
        continue;
      }
      if (!curImporter) continue;
      const m4 = /^    ([A-Za-z]+):\s*$/.exec(rawLine);
      if (m4) {
        const g = m4[1]!;
        curImporterGroup = g === "dependencies" || g === "optionalDependencies" ? g : "other";
        curImporterPkg = null;
        continue;
      }
      if (curImporterGroup === "other") continue;
      const m6 = /^      ([^ ].*?):\s*$/.exec(rawLine);
      if (m6) {
        curImporterPkg = unquoteYaml(m6[1]!);
        continue;
      }
      const m8 = /^        version:\s*(.+)$/.exec(rawLine);
      if (m8 && curImporterPkg) {
        importers.get(curImporter)![curImporterGroup][curImporterPkg] = unquoteYaml(m8[1]!);
      }
    } else if (section === "packages") {
      const m2 = /^  ([^ ].*?):\s*$/.exec(rawLine);
      if (m2) {
        flushPkg();
        const key = unquoteYaml(m2[1]!);
        const parsed = parsePackageKey(key);
        if (parsed) {
          curPkgKey = `${parsed.name}@${parsed.version}`;
          curPkgMeta = { name: parsed.name, version: parsed.version };
        }
        continue;
      }
      if (!curPkgMeta) continue;
      const mInt = /^    resolution:\s*\{[^}]*integrity:\s*([^\s,}]+)/.exec(rawLine);
      if (mInt) {
        const hex = integrityToSha512Hex(unquoteYaml(mInt[1]!));
        if (hex) curPkgMeta.sha512Hex = hex;
        continue;
      }
      const mOs = /^    os:\s*(\[.+\])\s*$/.exec(rawLine);
      if (mOs) {
        curPkgMeta.os = parseInlineYamlArray(mOs[1]!);
        continue;
      }
      const mCpu = /^    cpu:\s*(\[.+\])\s*$/.exec(rawLine);
      if (mCpu) {
        curPkgMeta.cpu = parseInlineYamlArray(mCpu[1]!);
        continue;
      }
      const mLibc = /^    libc:\s*(\[.+\])\s*$/.exec(rawLine);
      if (mLibc) {
        curPkgMeta.libc = parseInlineYamlArray(mLibc[1]!);
        continue;
      }
    } else if (section === "snapshots") {
      const m2 = /^  ([^ ].*?):(?:\s*\{\})?\s*$/.exec(rawLine);
      if (m2) {
        curSnapKey = unquoteYaml(m2[1]!);
        if (!snapshots.has(curSnapKey)) snapshots.set(curSnapKey, new Map());
        curSnapGroup = "other";
        continue;
      }
      if (!curSnapKey) continue;
      const m4 = /^    ([A-Za-z]+):\s*$/.exec(rawLine);
      if (m4) {
        const g = m4[1]!;
        curSnapGroup = g === "dependencies" || g === "optionalDependencies" ? g : "other";
        continue;
      }
      if (curSnapGroup === "other") continue;
      const m6 = /^      ([^ ].*?):\s*(.+)$/.exec(rawLine);
      if (m6) {
        const depName = unquoteYaml(m6[1]!);
        const depVer = unquoteYaml(m6[2]!);
        snapshots.get(curSnapKey)!.set(depName, depVer);
      }
    }
  }
  flushPkg();

  return { importers, packages, snapshots };
}

function buildNpmPurl(name: string, version: string): string {
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    const scope = encodeURIComponent(name.slice(0, slash));
    const pkg = encodeURIComponent(name.slice(slash + 1));
    return `pkg:npm/${scope}/${pkg}@${encodeURIComponent(version)}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
}

function loadInstalledLicenseIndex(extraNodeModulesDir?: string): Map<string, string> {
  const map = new Map<string, string>();

  // 1. Load overrides from third-party-licenses.config.json if present
  const cfgPath = NodePath.join(REPO_ROOT, "third-party-licenses.config.json");
  if (NodeFS.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(NodeFS.readFileSync(cfgPath, "utf8")) as {
        packageOverrides?: Record<string, { license?: string }>;
      };
      for (const [k, v] of Object.entries(cfg.packageOverrides ?? {})) {
        if (v?.license) map.set(k, v.license);
      }
    } catch {
      // ignore
    }
  }

  // 2. Index installed packages under root node_modules/.pnpm
  const pnpmStoreDir = NodePath.join(REPO_ROOT, "node_modules/.pnpm");
  const readPkgLicense = (pkgJsonPath: string) => {
    if (!NodeFS.existsSync(pkgJsonPath)) return;
    try {
      const pkg = JSON.parse(NodeFS.readFileSync(pkgJsonPath, "utf8")) as {
        name?: string;
        version?: string;
        license?: string | { type?: string };
      };
      if (!pkg.name || !pkg.version) return;
      const lic =
        typeof pkg.license === "string"
          ? pkg.license.trim()
          : typeof pkg.license?.type === "string"
            ? pkg.license.type.trim()
            : undefined;
      if (lic) {
        map.set(`${pkg.name}@${pkg.version}`, lic);
        if (!map.has(pkg.name)) map.set(pkg.name, lic);
      }
    } catch {
      // ignore malformed package.json
    }
  };

  if (NodeFS.existsSync(pnpmStoreDir)) {
    for (const entry of NodeFS.readdirSync(pnpmStoreDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      const nmDir = NodePath.join(pnpmStoreDir, entry.name, "node_modules");
      if (!NodeFS.existsSync(nmDir)) continue;
      for (const pkgEntry of NodeFS.readdirSync(nmDir, { withFileTypes: true })) {
        if (pkgEntry.name.startsWith(".")) continue;
        if (pkgEntry.name.startsWith("@")) {
          const scopeDir = NodePath.join(nmDir, pkgEntry.name);
          if (!NodeFS.existsSync(scopeDir)) continue;
          for (const sub of NodeFS.readdirSync(scopeDir, { withFileTypes: true })) {
            readPkgLicense(NodePath.join(scopeDir, sub.name, "package.json"));
          }
        } else {
          readPkgLicense(NodePath.join(nmDir, pkgEntry.name, "package.json"));
        }
      }
    }
  }

  // 3. Also index staged node_modules if supplied
  if (extraNodeModulesDir && NodeFS.existsSync(extraNodeModulesDir)) {
    for (const entry of NodeFS.readdirSync(extraNodeModulesDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@")) {
        const scopeDir = NodePath.join(extraNodeModulesDir, entry.name);
        for (const sub of NodeFS.readdirSync(scopeDir, { withFileTypes: true })) {
          readPkgLicense(NodePath.join(scopeDir, sub.name, "package.json"));
        }
      } else {
        readPkgLicense(NodePath.join(extraNodeModulesDir, entry.name, "package.json"));
      }
    }
  }

  return map;
}

function formatCdxLicense(
  rawLicense: string | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!rawLicense) return undefined;
  const trimmed = rawLicense.trim();
  if (!trimmed) return undefined;
  // Compound SPDX expressions use `expression`; single identifiers use `license.id`
  if (/\s+(?:OR|AND|WITH)\s+/i.test(trimmed) || trimmed.startsWith("(")) {
    return [{ expression: trimmed }];
  }
  if (/^[A-Za-z0-9.-]+$/.test(trimmed)) {
    return [{ license: { id: trimmed } }];
  }
  return [{ license: { name: trimmed } }];
}

function sha256File(filePath: string): string | undefined {
  if (!NodeFS.existsSync(filePath)) return undefined;
  const bytes = NodeFS.readFileSync(filePath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function detectElectronAndChromium(appDir?: string): {
  readonly electronVersion?: string;
  readonly chromiumVersion?: string;
} {
  let electronVersion: string | undefined;
  let chromiumVersion: string | undefined;

  for (const cand of [
    NodePath.join(REPO_ROOT, "apps/desktop/node_modules/electron/package.json"),
    NodePath.join(REPO_ROOT, "node_modules/electron/package.json"),
  ]) {
    if (NodeFS.existsSync(cand)) {
      const pkg = JSON.parse(NodeFS.readFileSync(cand, "utf8")) as { version?: string };
      if (pkg.version) {
        electronVersion = pkg.version;
        break;
      }
    }
  }
  if (!electronVersion) {
    const desktopPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(REPO_ROOT, "apps/desktop/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    electronVersion = desktopPkg.dependencies?.electron?.replace(/^[^\d]*/, "");
  }

  const frameworkCandidates = [
    ...(appDir
      ? [
          NodePath.join(
            appDir,
            "Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
          ),
        ]
      : []),
    NodePath.join(
      REPO_ROOT,
      "apps/desktop/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
    ),
    NodePath.join(REPO_ROOT, "apps/desktop/node_modules/electron/dist/electron"),
  ];
  for (const binPath of frameworkCandidates) {
    if (!NodeFS.existsSync(binPath)) continue;
    try {
      const buf = NodeFS.readFileSync(binPath);
      const match = /Chrome\/(\d+\.\d+\.\d+\.\d+)/.exec(buf.toString("latin1"));
      if (match?.[1]) {
        chromiumVersion = match[1];
        break;
      }
    } catch {
      // ignore
    }
  }

  return {
    ...(electronVersion !== undefined ? { electronVersion } : {}),
    ...(chromiumVersion !== undefined ? { chromiumVersion } : {}),
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const platform = TARGET_PLATFORMS[args.target];
  const lockPath = NodePath.join(REPO_ROOT, "pnpm-lock.yaml");
  const lock = parsePnpmLockDocument2(lockPath);
  const licenseIndex = loadInstalledLicenseIndex(args.stagedNodeModules);

  const rootImporters =
    args.kind === "desktop"
      ? ["apps/desktop", "apps/server", "apps/web"]
      : ["apps/server", "apps/web"];

  const visitedImporters = new Set<string>();
  const visitedSnapshots = new Set<string>();
  const includedPackages = new Map<string, PackageMeta>();
  const depGraph = new Map<string, Set<string>>();

  const rootBomRef = `pkg:generic/tenignull/n8gnull-${args.kind}@${encodeURIComponent(args.tag)}?target=${args.target}`;
  const rootDirectDeps = new Set<string>();

  const shouldExcludePackage = (name: string): boolean => {
    if (name.startsWith("@pnpm/exe") || name.startsWith("@types/")) return true;
    if (
      args.disableBrowserImport &&
      (name === "@napi-rs/keyring" || name.startsWith("@napi-rs/keyring-"))
    ) {
      return true;
    }
    // Foreign OS package-name heuristic defense-in-depth (in addition to lockfile os/cpu/libc)
    if (
      platform.os === "darwin" &&
      /(?:^|[-/])(linux|win32|freebsd|android|sunos)(?:[-.]|$)/.test(name)
    ) {
      return true;
    }
    if (
      platform.os === "linux" &&
      /(?:^|[-/])(darwin|win32|freebsd|android|sunos)(?:[-.]|$)/.test(name)
    ) {
      return true;
    }
    if (platform.libc === "glibc" && /(?:^|[-.])musl(?:[-.]|$)/.test(name)) {
      return true;
    }
    if (
      platform.cpu === "arm64" &&
      /(?:^|[-.])(x64|ia32|x86_64|ppc64|s390x|loong64)(?:[-.]|$)/.test(name)
    ) {
      return true;
    }
    if (
      platform.cpu === "x64" &&
      /(?:^|[-.])(arm64|aarch64|ia32|ppc64|s390x|loong64)(?:[-.]|$)/.test(name)
    ) {
      return true;
    }
    return false;
  };

  const enqueueSnapshot = (snapKey: string, parentBomRef: string): void => {
    const parsed = parsePackageKey(snapKey);
    if (!parsed) return;
    if (shouldExcludePackage(parsed.name)) return;

    const pkgKey = `${parsed.name}@${parsed.version}`;
    const pkgMeta = lock.packages.get(pkgKey);
    if (pkgMeta) {
      if (
        !matchesPlatformList(pkgMeta.os, platform.os) ||
        !matchesPlatformList(pkgMeta.cpu, platform.cpu) ||
        !matchesPlatformList(pkgMeta.libc, platform.libc)
      ) {
        return;
      }
    }

    const bomRef = buildNpmPurl(parsed.name, parsed.version);
    if (parentBomRef === rootBomRef) {
      rootDirectDeps.add(bomRef);
    } else {
      if (!depGraph.has(parentBomRef)) depGraph.set(parentBomRef, new Set());
      depGraph.get(parentBomRef)!.add(bomRef);
    }

    if (!includedPackages.has(pkgKey)) {
      includedPackages.set(
        pkgKey,
        pkgMeta ?? { key: pkgKey, name: parsed.name, version: parsed.version },
      );
    }

    if (visitedSnapshots.has(snapKey)) return;
    visitedSnapshots.add(snapKey);

    const children = lock.snapshots.get(snapKey);
    if (!children) return;
    for (const [childName, childVer] of children.entries()) {
      const childSnap = normalizeSnapshotRef(childName, childVer);
      if (!childSnap) continue;
      enqueueSnapshot(childSnap, bomRef);
    }
  };

  const walkImporter = (importerKey: string): void => {
    if (visitedImporters.has(importerKey)) return;
    visitedImporters.add(importerKey);
    const imp = lock.importers.get(importerKey);
    if (!imp) return;

    for (const group of [imp.dependencies, imp.optionalDependencies]) {
      for (const [depName, depVer] of Object.entries(group)) {
        if (depVer.startsWith("link:")) {
          const targetImporter = NodePath.posix.normalize(
            NodePath.posix.join(importerKey, depVer.slice("link:".length)),
          );
          walkImporter(targetImporter);
          continue;
        }
        const snap = normalizeSnapshotRef(depName, depVer);
        if (!snap) continue;
        enqueueSnapshot(snap, rootBomRef);
      }
    }
  };

  for (const imp of rootImporters) {
    walkImporter(imp);
  }

  // Also include any external packages physically staged in --staged-node-modules
  if (args.stagedNodeModules && NodeFS.existsSync(args.stagedNodeModules)) {
    const inspectStagedPkg = (pkgDir: string, fallbackName: string) => {
      const manifestPath = NodePath.join(pkgDir, "package.json");
      if (!NodeFS.existsSync(manifestPath)) return;
      const pkg = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
        name?: string;
        version?: string;
      };
      const name = pkg.name ?? fallbackName;
      const version = pkg.version ?? "0.0.0";
      if (shouldExcludePackage(name)) return;
      const pkgKey = `${name}@${version}`;
      if (!includedPackages.has(pkgKey)) {
        includedPackages.set(pkgKey, lock.packages.get(pkgKey) ?? { key: pkgKey, name, version });
      }
      rootDirectDeps.add(buildNpmPurl(name, version));
    };

    for (const entry of NodeFS.readdirSync(args.stagedNodeModules, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = NodePath.join(args.stagedNodeModules, entry.name);
      if (entry.name.startsWith("@")) {
        for (const sub of NodeFS.readdirSync(full, { withFileTypes: true })) {
          inspectStagedPkg(NodePath.join(full, sub.name), `${entry.name}/${sub.name}`);
        }
      } else {
        inspectStagedPkg(full, entry.name);
      }
    }
  }

  interface CdxComponent {
    readonly type: "library" | "framework" | "application";
    readonly "bom-ref": string;
    readonly name: string;
    readonly version: string;
    readonly purl: string;
    readonly licenses?: ReadonlyArray<Record<string, unknown>>;
    readonly hashes?: ReadonlyArray<{ readonly alg: string; readonly content: string }>;
  }

  const components: CdxComponent[] = [];

  for (const pkgKey of [...includedPackages.keys()].sort()) {
    const meta = includedPackages.get(pkgKey)!;
    const purl = buildNpmPurl(meta.name, meta.version);
    const licenseRaw = licenseIndex.get(pkgKey) ?? licenseIndex.get(meta.name);
    const licenses = formatCdxLicense(licenseRaw);
    const hashes = meta.sha512Hex ? [{ alg: "SHA-512", content: meta.sha512Hex }] : undefined;

    components.push({
      type: meta.name === "electron" ? "framework" : "library",
      "bom-ref": purl,
      name: meta.name,
      version: meta.version,
      purl,
      ...(licenses ? { licenses } : {}),
      ...(hashes ? { hashes } : {}),
    });
  }

  // The web bundle contains both Ghostty modules and the Markdown parser.
  const revision = NodeFS.readFileSync(
    NodePath.join(REPO_ROOT, "native/libghostty-vt/VERSION"),
    "utf8",
  ).trim();
  const generated = "apps/web/src/terminal/ghostty/generated";
  for (const [file, name, component, version, license] of [
    [
      `${generated}/ghostty-vt.wasm`,
      "libghostty-vt-wasm",
      "ghostty/libghostty-vt-wasm",
      `1.0.2+${revision}`,
      "MIT",
    ],
    [
      `${generated}/ghostty-write-pty.wasm`,
      "ghostty-write-pty",
      "ghostty/ghostty-write-pty",
      args.tag,
      "MIT",
    ],
    [
      "apps/web/deps/words/dist/words.wasm",
      "@pierre/words-wasm",
      "pierre/words-wasm",
      "0.2.2-t3.4",
      "Apache-2.0",
    ],
  ] as const) {
    const digest = sha256File(NodePath.join(REPO_ROOT, file));
    if (!digest) throw new Error(`Build the web app before generating its SBOM. Missing ${file}`);
    const ref = `pkg:generic/${component}@${encodeURIComponent(version)}`;
    rootDirectDeps.add(ref);
    components.push({
      type: "library",
      "bom-ref": ref,
      name,
      version,
      purl: ref,
      licenses: [{ license: { id: license } }],
      hashes: [{ alg: "SHA-256", content: digest }],
    });
  }

  // Bundled desktop runtimes: Electron (already in npm graph if present), Chromium, and Node.js server helper
  if (args.kind === "desktop") {
    const { electronVersion, chromiumVersion } = detectElectronAndChromium(args.appDir);
    if (electronVersion && !includedPackages.has(`electron@${electronVersion}`)) {
      const ref = buildNpmPurl("electron", electronVersion);
      rootDirectDeps.add(ref);
      const lockElectron = lock.packages.get(`electron@${electronVersion}`);
      components.push({
        type: "framework",
        "bom-ref": ref,
        name: "electron",
        version: electronVersion,
        purl: ref,
        licenses: [{ license: { id: "MIT" } }],
        ...(lockElectron?.sha512Hex
          ? { hashes: [{ alg: "SHA-512", content: lockElectron.sha512Hex }] }
          : {}),
      });
    }
    if (chromiumVersion) {
      const ref = `pkg:generic/chromium/chromium@${chromiumVersion}`;
      rootDirectDeps.add(ref);
      components.push({
        type: "framework",
        "bom-ref": ref,
        name: "chromium",
        version: chromiumVersion,
        purl: ref,
        licenses: [{ license: { id: "BSD-3-Clause" } }],
      });
    }
    const rootPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(REPO_ROOT, "package.json"), "utf8"),
    ) as { engines?: { node?: string } };
    const nodeVersion =
      process.version.replace(/^v/, "") ||
      rootPkg.engines?.node?.replace(/^[^\d]*/, "") ||
      "26.15.0";
    const helperSha = args.appDir
      ? sha256File(NodePath.join(args.appDir, "Contents/Helpers/n8gnull-server"))
      : undefined;
    const nodeRef = `pkg:generic/nodejs/node@${nodeVersion}`;
    rootDirectDeps.add(nodeRef);
    components.push({
      type: "application",
      "bom-ref": nodeRef,
      name: "nodejs",
      version: nodeVersion,
      purl: nodeRef,
      licenses: [{ license: { id: "MIT" } }],
      ...(helperSha ? { hashes: [{ alg: "SHA-256", content: helperSha }] } : {}),
    });
  }

  // Self-validate zero foreign-OS / pnpm-exe / dev-only pollution
  const componentRefs = new Set(components.map((c) => c["bom-ref"]));
  for (const c of components) {
    if (c.name.startsWith("@pnpm/exe")) {
      throw new Error(`SBOM validation failed: leaked build-tool package ${c.name}`);
    }
    if (
      c.name === "vitest" ||
      c.name === "@effect/vitest" ||
      c.name === "knip" ||
      c.name.startsWith("@types/")
    ) {
      throw new Error(`SBOM validation failed: leaked dev-only package ${c.name}`);
    }
  }

  const dependencies: Array<{ readonly ref: string; readonly dependsOn: readonly string[] }> = [
    {
      ref: rootBomRef,
      dependsOn: [...rootDirectDeps].filter((r) => componentRefs.has(r)).sort(),
    },
  ];
  for (const ref of [...depGraph.keys()].sort()) {
    if (!componentRefs.has(ref)) continue;
    const targets = [...depGraph.get(ref)!].filter((r) => componentRefs.has(r)).sort();
    dependencies.push({ ref, dependsOn: targets });
  }

  const sbom = {
    $schema: "http://cyclonedx.org/schema/bom-1.5.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${NodeCrypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: {
        components: [
          {
            type: "application",
            name: "n8gnull-generate-sbom",
            version: "1.0.0",
          },
        ],
      },
      component: {
        type: "application",
        "bom-ref": rootBomRef,
        name: args.kind === "desktop" ? "n8gnull-desktop" : "n8gnull-server",
        version: args.tag,
        purl: rootBomRef,
        licenses: [{ license: { id: "MIT" } }],
      },
    },
    components,
    dependencies,
  };

  NodeFS.mkdirSync(NodePath.dirname(args.output), { recursive: true });
  NodeFS.writeFileSync(args.output, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");

  const withPurl = components.filter((c) => Boolean(c.purl)).length;
  const withLic = components.filter((c) => Boolean(c.licenses?.length)).length;
  const withHash = components.filter((c) => Boolean(c.hashes?.length)).length;
  console.log(
    `[generate-sbom] Wrote ${args.output} (${args.kind}/${args.target}): ${components.length} components (${withPurl} purl, ${withLic} licenses, ${withHash} hashes), ${dependencies.length} dependency graph nodes.`,
  );
}

main();
