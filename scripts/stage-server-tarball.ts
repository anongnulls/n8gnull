#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Packaging script stages runtime modules, tarballs, and SHA-256 checksums.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import rootPackageJson from "../package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import {
  buildLockfilePinnedOverrides,
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  resolveFffNativeDependencies,
  STAGE_INSTALL_ARGS,
  verifyStagedNodeModulesAgainstLockfile,
} from "./lib/stage-helpers.ts";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";

const Target = Schema.Literals(["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"]);
type Target = typeof Target.Type;

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const encodePrettyJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
const decodePackageManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
    }),
  ),
);

const StageWorkspaceConfig = Schema.Struct({
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

const REQUIRED_RUNTIME_PACKAGES = [
  "@anthropic-ai/claude-agent-sdk",
  "node-pty",
  "@ff-labs/fff-node",
  "ffi-rs",
] as const;
const TARGET_NATIVE_PACKAGES: Record<Target, ReadonlyArray<string>> = {
  "darwin-arm64": ["@yuuang/ffi-rs-darwin-arm64", "@ff-labs/fff-bin-darwin-arm64"],
  "darwin-x64": ["@yuuang/ffi-rs-darwin-x64", "@ff-labs/fff-bin-darwin-x64"],
  "linux-x64": ["@yuuang/ffi-rs-linux-x64-gnu", "@ff-labs/fff-bin-linux-x64-gnu"],
  "linux-arm64": ["@yuuang/ffi-rs-linux-arm64-gnu", "@ff-labs/fff-bin-linux-arm64-gnu"],
};
const BANNED_STAGED_PACKAGES = [
  "@cursor/sdk",
  "posthog-js",
  "posthog-node",
  "@clerk",
  "electron-updater",
  "playwright-core",
  "koffi",
  "heic-to",
  "@breezystack/lamejs",
  "transcribe-cpp",
  "speech-rule-engine",
  "canvas-confetti",
] as const;

export class StageServerTarballError extends Schema.TaggedError<StageServerTarballError>()(
  "StageServerTarballError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

function targetMetadata(target: Target): {
  readonly platform: "linux" | "mac";
  readonly arch: "x64" | "arm64";
  readonly prebuildKey: Target;
} {
  switch (target) {
    case "linux-x64":
      return { platform: "linux", arch: "x64", prebuildKey: "linux-x64" };
    case "linux-arm64":
      return { platform: "linux", arch: "arm64", prebuildKey: "linux-arm64" };
    case "darwin-arm64":
      return { platform: "mac", arch: "arm64", prebuildKey: "darwin-arm64" };
    case "darwin-x64":
      return { platform: "mac", arch: "x64", prebuildKey: "darwin-x64" };
  }
}

const collectStreamText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runCheckedCommand = Effect.fn("stageServerTarball.runCheckedCommand")(function* (
  command: ChildProcess.Command,
  label: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stdout, stderr, exitCode } = yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(command);
      return yield* Effect.all(
        {
          stdout: collectStreamText(child.stdout),
          stderr: collectStreamText(child.stderr),
          exitCode: child.exitCode.pipe(Effect.map(Number)),
        },
        { concurrency: "unbounded" },
      );
    }),
  );
  if (exitCode !== 0) {
    return yield* new StageServerTarballError({
      reason: `${label} failed (exit ${String(exitCode)}):\n${stdout}\n${stderr}`.trim(),
    });
  }
  return { stdout, stderr };
});

const removeNestedBinAndMapFiles = Effect.fn("stageServerTarball.removeNestedBinAndMapFiles")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    root: string,
    removeMaps: boolean,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries) {
      const child = path.join(root, entry);
      if (entry === ".bin" || (removeMaps && entry.endsWith(".map"))) {
        yield* fs.remove(child, { recursive: true, force: true });
        continue;
      }
      const stat = yield* fs.stat(child).pipe(Effect.option);
      if (Option.isSome(stat) && stat.value.type === "Directory") {
        yield* removeNestedBinAndMapFiles(fs, path, child, removeMaps);
      }
    }
  },
);

const materializeSymlinksUnderNodeModules = Effect.fn(
  "stageServerTarball.materializeSymlinksUnderNodeModules",
)(function* (fs: FileSystem.FileSystem, path: Path.Path, nodeModulesDir: string) {
  const topEntries = yield* fs.readDirectory(nodeModulesDir).pipe(Effect.orElseSucceed(() => []));
  for (const entry of topEntries) {
    if (entry.startsWith(".")) continue;
    const entryPath = path.join(nodeModulesDir, entry);
    if (entry.startsWith("@")) {
      const scoped = yield* fs.readDirectory(entryPath).pipe(Effect.orElseSucceed(() => []));
      for (const scopedEntry of scoped) {
        yield* materializeSingleEntry(fs, path.join(entryPath, scopedEntry));
      }
    } else {
      yield* materializeSingleEntry(fs, entryPath);
    }
  }
});

const materializeSingleEntry = Effect.fn("stageServerTarball.materializeSingleEntry")(function* (
  fs: FileSystem.FileSystem,
  candidatePath: string,
) {
  const linkTarget = yield* fs.readLink(candidatePath).pipe(Effect.option);
  if (Option.isNone(linkTarget)) return;
  const resolved = yield* fs.realPath(candidatePath);
  const stagingCopy = `${candidatePath}.deref`;
  yield* fs.remove(stagingCopy, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.copy(resolved, stagingCopy);
  yield* fs.remove(candidatePath, { recursive: true, force: true });
  yield* fs.rename(stagingCopy, candidatePath);
});

const collectStagedPackagesForSbom = Effect.fn("stageServerTarball.collectStagedPackagesForSbom")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, nodeModulesDir: string) {
    const components: Array<{ readonly name: string; readonly version: string }> = [];
    const readPackage = Effect.fn("stageServerTarball.readPackage")(function* (
      pkgDir: string,
      fallbackName: string,
    ) {
      const manifestPath = path.join(pkgDir, "package.json");
      if (!(yield* fs.exists(manifestPath))) return;
      const raw = yield* fs.readFileString(manifestPath);
      const parsed = yield* decodePackageManifest(raw);
      components.push({
        name: parsed.name ?? fallbackName,
        version: parsed.version ?? "0.0.0",
      });
    });

    const entries = yield* fs.readDirectory(nodeModulesDir).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries.sort()) {
      if (entry.startsWith(".")) continue;
      const full = path.join(nodeModulesDir, entry);
      if (entry.startsWith("@")) {
        const scoped = yield* fs.readDirectory(full).pipe(Effect.orElseSucceed(() => []));
        for (const sub of scoped.sort()) {
          yield* readPackage(path.join(full, sub), `${entry}/${sub}`);
        }
      } else {
        yield* readPackage(full, entry);
      }
    }
    return components;
  },
);

const stageServerTarball = Effect.fn("stageServerTarball")(function* (input: {
  readonly target: Target;
  readonly tag: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const { platform, arch, prebuildKey } = targetMetadata(input.target);

  const serverDist = path.join(repoRoot, "apps/server/dist");
  const serverEntry = path.join(serverDist, "bin.mjs");
  const clientIndex = path.join(serverDist, "client/index.html");
  if (!(yield* fs.exists(serverEntry)) || !(yield* fs.exists(clientIndex))) {
    return yield* new StageServerTarballError({
      reason: `Built server not found under ${serverDist}. Run "pnpm build" first.`,
    });
  }

  const requiredDocs = [
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_LICENSES.txt",
    "PRIVACY_AUDIT.md",
    "SECURITY.md",
  ];
  for (const doc of requiredDocs) {
    if (!(yield* fs.exists(path.join(repoRoot, doc)))) {
      return yield* new StageServerTarballError({
        reason: `Required release notice file missing: ${doc}`,
      });
    }
  }

  const workspace = yield* decodeWorkspaceConfig(
    yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml")),
  );
  const catalog = workspace.catalog ?? {};
  const serverDependencies = resolveCatalogDependencies(
    serverPackageJson.dependencies,
    catalog,
    "apps/server",
  );
  const fffNodeVersion = serverDependencies["@ff-labs/fff-node"];
  if (fffNodeVersion === undefined) {
    return yield* new StageServerTarballError({
      reason: "apps/server/package.json is missing @ff-labs/fff-node.",
    });
  }

  const resolveLockedFfiRsVersion = Effect.gen(function* () {
    const fffLink = path.join(repoRoot, "apps/server/node_modules/@ff-labs/fff-node");
    if (yield* fs.exists(fffLink)) {
      const fffReal = yield* fs.realPath(fffLink);
      const siblingManifest = path.resolve(fffReal, "../../ffi-rs/package.json");
      if (yield* fs.exists(siblingManifest)) {
        const parsed = yield* decodePackageManifest(yield* fs.readFileString(siblingManifest));
        if (parsed.version) return parsed.version;
      }
    }
    const pnpmStoreDir = path.join(repoRoot, "node_modules/.pnpm");
    const storeEntries = yield* fs
      .readDirectory(pnpmStoreDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const entry of storeEntries) {
      if (!entry.startsWith("ffi-rs@")) continue;
      const manifestPath = path.join(pnpmStoreDir, entry, "node_modules/ffi-rs/package.json");
      if (!(yield* fs.exists(manifestPath))) continue;
      const parsed = yield* decodePackageManifest(yield* fs.readFileString(manifestPath));
      if (parsed.version) return parsed.version;
    }
    return yield* new StageServerTarballError({
      reason: "Could not resolve locked ffi-rs version from workspace node_modules/.pnpm.",
    });
  });

  const rawRuntimeDependencies = {
    ...selectCliRuntimeExternalDependencies(serverDependencies),
    ...resolveFffNativeDependencies(platform, arch, fffNodeVersion),
  };
  const runtimeDependencies: Record<string, string> = {};
  for (const [pkgName, spec] of Object.entries(rawRuntimeDependencies)) {
    if (
      spec.startsWith("workspace:") ||
      spec.startsWith("file:") ||
      spec.startsWith("npm:") ||
      spec.startsWith("link:")
    ) {
      runtimeDependencies[pkgName] = spec;
      continue;
    }
    const installedManifest = path.join(
      repoRoot,
      "apps/server/node_modules",
      pkgName,
      "package.json",
    );
    if (yield* fs.exists(installedManifest)) {
      const parsed = yield* decodePackageManifest(yield* fs.readFileString(installedManifest));
      if (parsed.version) {
        runtimeDependencies[pkgName] = parsed.version;
        continue;
      }
    }
    runtimeDependencies[pkgName] = spec;
  }

  const lockedFfiRsVersion = yield* resolveLockedFfiRsVersion;
  const patchedDependencies = createStagePatchedDependencies(
    workspace.patchedDependencies ?? {},
    runtimeDependencies,
  );
  const baseOverrides = resolveCatalogDependencies(
    workspace.overrides ?? {},
    catalog,
    "apps/server",
  );
  const resolvedOverrides =
    baseOverrides["ffi-rs"] === undefined
      ? { ...baseOverrides, "ffi-rs": lockedFfiRsVersion }
      : baseOverrides;

  const stem = `n8gnull-server-${input.tag}-${input.target}`;
  const stageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-server-stage-" });
  const stagedDir = path.join(stageRoot, stem);
  yield* fs.makeDirectory(stagedDir, { recursive: true });

  yield* Effect.log(`[stage-server-tarball] Staging ${stem}...`);
  yield* fs.copy(serverDist, path.join(stagedDir, "dist"));
  yield* removeNestedBinAndMapFiles(fs, path, path.join(stagedDir, "dist"), true);

  yield* fs.writeFileString(
    path.join(stagedDir, "package.json"),
    `${yield* encodePrettyJson({
      name: "n8gnull-server",
      version: serverPackageJson.version,
      private: true,
      type: "module",
      packageManager: rootPackageJson.packageManager,
      dependencies: runtimeDependencies,
    })}\n`,
  );

  const lockfilePinnedOverrides = yield* buildLockfilePinnedOverrides(repoRoot, resolvedOverrides);
  const stageWorkspace = {
    ...createStageWorkspaceConfig({
      platform,
      arch,
      ...(workspace.allowBuilds ? { allowBuilds: workspace.allowBuilds } : {}),
      patchedDependencies,
      overrides: lockfilePinnedOverrides,
    }),
    nodeLinker: "hoisted" as const,
  };
  yield* fs.writeFileString(
    path.join(stagedDir, "pnpm-workspace.yaml"),
    yield* encodeStageWorkspaceConfig(stageWorkspace),
  );

  if (Object.keys(patchedDependencies).length > 0) {
    yield* fs.copy(path.join(repoRoot, "patches"), path.join(stagedDir, "patches"));
  }
  const copiedOverrideRoots: string[] = [];
  for (const overrideValue of Object.values(resolvedOverrides)) {
    if (typeof overrideValue === "string" && overrideValue.startsWith("file:")) {
      const relPkg = overrideValue.slice("file:".length);
      const srcDir = path.join(repoRoot, relPkg);
      const dstDir = path.join(stagedDir, relPkg);
      if (yield* fs.exists(srcDir)) {
        yield* fs.makeDirectory(path.dirname(dstDir), { recursive: true });
        yield* fs.copy(srcDir, dstDir);
        const topSegment = relPkg.replace(/^\.\//, "").split("/")[0];
        if (topSegment) copiedOverrideRoots.push(topSegment);
      }
    }
  }

  const localVp = path.join(repoRoot, "node_modules/.bin/vp");
  const pkgManager = (yield* fs.exists(localVp)) ? localVp : "pnpm";
  const installCmd = yield* resolveSpawnCommand(pkgManager, [...STAGE_INSTALL_ARGS]);
  yield* runCheckedCommand(
    ChildProcess.make(installCmd.command, installCmd.args, {
      cwd: stagedDir,
      shell: installCmd.shell,
      stdout: "pipe",
      stderr: "pipe",
    }),
    `${pkgManager} install --prod (server tarball externals)`,
  );

  const nodeModulesDir = path.join(stagedDir, "node_modules");
  yield* materializeSymlinksUnderNodeModules(fs, path, nodeModulesDir);
  yield* verifyStagedNodeModulesAgainstLockfile(repoRoot, nodeModulesDir);
  if (platform === "linux") {
    for (const scope of ["@yuuang", "@ff-labs"]) {
      const scopeDir = path.join(nodeModulesDir, scope);
      if (!(yield* fs.exists(scopeDir))) continue;
      for (const entry of yield* fs.readDirectory(scopeDir)) {
        if (entry.includes("-musl")) {
          yield* fs.remove(path.join(scopeDir, entry), { recursive: true, force: true });
        }
      }
    }
  }

  const prebuildsDir = path.join(nodeModulesDir, "node-pty/prebuilds");
  const foreignPrebuilds = (yield* fs
    .readDirectory(prebuildsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
    (entry) => entry !== prebuildKey,
  );

  for (const cleanup of [
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "patches",
    ...new Set(copiedOverrideRoots),
    "node_modules/.pnpm",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
    "node_modules/.bin",
    ...foreignPrebuilds.map((entry) => path.join("node_modules/node-pty/prebuilds", entry)),
  ]) {
    yield* fs.remove(path.join(stagedDir, cleanup), { recursive: true, force: true });
  }
  yield* removeNestedBinAndMapFiles(fs, path, nodeModulesDir, true);

  for (const reqPkg of [...REQUIRED_RUNTIME_PACKAGES, ...TARGET_NATIVE_PACKAGES[input.target]]) {
    if (!(yield* fs.exists(path.join(nodeModulesDir, reqPkg)))) {
      return yield* new StageServerTarballError({
        reason: `Expected staged runtime package missing: node_modules/${reqPkg}`,
      });
    }
  }
  for (const banned of BANNED_STAGED_PACKAGES) {
    if (yield* fs.exists(path.join(nodeModulesDir, banned))) {
      return yield* new StageServerTarballError({
        reason: `Banned package leaked into staged tarball: node_modules/${banned}`,
      });
    }
  }

  // Write clean runtime package manifest (omitting packageManager / workspace staging fields).
  yield* fs.writeFileString(
    path.join(stagedDir, "package.json"),
    `${yield* encodePrettyJson({
      name: "n8gnull-server",
      version: serverPackageJson.version,
      private: true,
      type: "module",
      license: "MIT AND OFL-1.1 AND CC-BY-4.0",
      repository: serverPackageJson.repository,
      bin: {
        n8gnull: "./bin/n8gnull",
      },
      engines: {
        node: ">=24.10",
      },
      dependencies: runtimeDependencies,
    })}\n`,
  );

  const binDir = path.join(stagedDir, "bin");
  const binScriptPath = path.join(binDir, "n8gnull");
  yield* fs.makeDirectory(binDir, { recursive: true });
  yield* fs.writeFileString(
    binScriptPath,
    `#!/usr/bin/env sh
set -eu

SOURCE="$0"
while [ -L "$SOURCE" ]; do
  DIR="$(CDPATH= cd -- "$(dirname -- "$SOURCE")" && pwd)"
  LINK="$(readlink "$SOURCE")"
  case "$LINK" in
    /*) SOURCE="$LINK" ;;
    *) SOURCE="$DIR/$LINK" ;;
  esac
done

ROOT="$(CDPATH= cd -- "$(dirname -- "$SOURCE")/.." && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "n8gnull requires Node.js (>=24.10; built against 26.15.0) on PATH." >&2
  exit 127
fi

exec node "$ROOT/dist/bin.mjs" "$@"
`,
  );
  yield* fs.chmod(binScriptPath, 0o755);

  for (const doc of requiredDocs) {
    yield* fs.copyFile(path.join(repoRoot, doc), path.join(stagedDir, doc));
  }

  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const matchesHost = input.target === `${hostPlatform}-${hostArch}`;

  if (matchesHost) {
    const isolatedHome = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-tarball-home-" });
    const smokeEnv = {
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: isolatedHome,
      N8GNULL_HOME: path.join(isolatedHome, ".n8gnull"),
      N8GNULL_STRICT_EGRESS: "1",
    };
    const versionOut = yield* runCheckedCommand(
      ChildProcess.make(binScriptPath, ["--version"], {
        cwd: NodeOS.tmpdir(),
        env: smokeEnv,
        extendEnv: false,
        stdout: "pipe",
        stderr: "pipe",
      }),
      "tarball smoke (--version)",
    );
    yield* runCheckedCommand(
      ChildProcess.make(binScriptPath, ["--help"], {
        cwd: NodeOS.tmpdir(),
        env: smokeEnv,
        extendEnv: false,
        stdout: "pipe",
        stderr: "pipe",
      }),
      "tarball smoke (--help)",
    );
    const reportedVersion = versionOut.stdout.trim();
    const expectedVersion = `n8gnull v${serverPackageJson.version}`;
    if (reportedVersion !== expectedVersion) {
      return yield* new StageServerTarballError({
        reason: `Tarball smoke (--version) returned "${reportedVersion}", expected "${expectedVersion}".`,
      });
    }
    const fffEntryPath = path.join(nodeModulesDir, "@ff-labs/fff-node/dist/index.js");
    const fffProbeOut = yield* runCheckedCommand(
      ChildProcess.make(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[1]).href); if (!m.binaryExists()) throw new Error("fff binary missing"); console.log(m.findBinary());',
          fffEntryPath,
        ],
        {
          cwd: stagedDir,
          env: smokeEnv,
          extendEnv: false,
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
      "tarball smoke (@ff-labs/fff-node native load)",
    );
    yield* Effect.log(
      `[stage-server-tarball] Host smoke passed (--version => ${reportedVersion}, fff => ${fffProbeOut.stdout.trim()}).`,
    );
  }

  const outputDir = path.resolve(input.outputDir);
  yield* fs.makeDirectory(outputDir, { recursive: true });
  const archiveName = `${stem}.tar.gz`;
  const archivePath = path.join(outputDir, archiveName);
  yield* fs.remove(archivePath, { force: true });

  yield* runCheckedCommand(
    ChildProcess.make(
      "tar",
      [
        // GNU tar needs --hard-dereference; macOS bsdtar already archives in-tree hard links
        // safely but would embed Apple xattrs that GNU tar on the target warns about.
        ...(hostPlatform === "linux" ? ["--hard-dereference"] : []),
        ...(hostPlatform === "darwin" ? ["--no-mac-metadata", "--no-xattrs"] : []),
        "-czf",
        archivePath,
        "-C",
        stageRoot,
        stem,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    ),
    `tar (${archiveName})`,
  );

  const archiveBytes = yield* fs.readFile(archivePath);
  const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
  yield* fs.writeFileString(
    path.join(outputDir, `SHA256SUMS-${input.target}.txt`),
    `${sha256}  ${archiveName}\n`,
  );

  const stagedPackages = yield* collectStagedPackagesForSbom(fs, path, nodeModulesDir);
  const sbomPath = path.join(outputDir, `sbom-${input.target}.cdx.json`);
  yield* runCheckedCommand(
    ChildProcess.make(
      process.execPath,
      [
        path.join(repoRoot, "scripts/generate-sbom.ts"),
        "--kind",
        "server",
        "--target",
        input.target,
        "--tag",
        input.tag,
        "--staged-node-modules",
        nodeModulesDir,
        "--output",
        sbomPath,
      ],
      { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
    ),
    "generate CycloneDX 1.5 server SBOM",
  );

  yield* Effect.log(
    `[stage-server-tarball] Wrote ${archivePath} (${String(stagedPackages.length)} staged packages, sha256=${sha256.slice(0, 12)}...).`,
  );
});

const command = Command.make(
  "stage-server-tarball",
  {
    target: Flag.Literals("target", Target.literals).pipe(
      Flag.withDescription(`Target triple: ${Target.literals.join(", ")}.`),
    ),
    tag: Flag.String("tag").pipe(
      Flag.withDescription("Release tag or build identifier included in archive filenames."),
      Flag.withDefault("dev"),
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Output directory for tarball, SHA256SUMS, and SBOM."),
      Flag.withDefault("release-artifacts"),
    ),
  },
  (input) => stageServerTarball(input).pipe(Effect.scoped),
);

const runtimeLayer = Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer);

if (import.meta.main) {
  Command.run(command, { version: rootPackageJson.packageManager }).pipe(
    Effect.scoped,
    Effect.provide(runtimeLayer),
    NodeRuntime.runMain,
  );
}
