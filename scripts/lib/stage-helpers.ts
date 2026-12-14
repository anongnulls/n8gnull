import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export type StagePlatform = "mac" | "linux" | "win";
export type StageArch = "arm64" | "x64" | "universal";

export const STAGE_INSTALL_ARGS = [
  "install",
  "--prod",
  "--prefer-offline",
  "--no-frozen-lockfile",
  "--ignore-scripts",
] as const;

export interface StageWorkspaceConfig {
  readonly supportedArchitectures: {
    readonly os: readonly string[];
    readonly cpu: readonly string[];
    readonly libc?: readonly string[];
  };
  readonly allowBuilds?: Record<string, boolean>;
  readonly patchedDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
}

export function resolveFffNativeDependencies(
  platform: StagePlatform,
  arch: StageArch,
  version: string,
): Record<string, string> {
  const architectures = arch === "universal" ? (["arm64", "x64"] as const) : [arch];

  if (platform === "mac") {
    return Object.fromEntries(
      architectures.map((architecture) => [`@ff-labs/fff-bin-darwin-${architecture}`, version]),
    );
  }

  if (platform === "win") {
    return Object.fromEntries(
      architectures.map((architecture) => [`@ff-labs/fff-bin-win32-${architecture}`, version]),
    );
  }

  return Object.fromEntries(
    architectures.map((architecture) => [`@ff-labs/fff-bin-linux-${architecture}-gnu`, version]),
  );
}

export function createStageWorkspaceConfig(input: {
  readonly platform: StagePlatform;
  readonly arch: StageArch;
  readonly allowBuilds?: Record<string, boolean>;
  readonly patchedDependencies?: Record<string, string>;
  readonly overrides?: Record<string, string>;
}): StageWorkspaceConfig {
  const { platform, arch, allowBuilds, patchedDependencies, overrides } = input;
  const hostOs = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  const hostCpu = arch === "universal" ? ["arm64", "x64"] : [arch];
  const supportedArchitectures =
    platform === "linux"
      ? { os: [hostOs], cpu: hostCpu, libc: ["glibc"] }
      : { os: [hostOs], cpu: hostCpu };

  return {
    supportedArchitectures,
    ...(allowBuilds && Object.keys(allowBuilds).length > 0 ? { allowBuilds } : {}),
    ...(patchedDependencies && Object.keys(patchedDependencies).length > 0
      ? { patchedDependencies }
      : {}),
    ...(overrides && Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

export class StagedLockfileVerificationError extends Schema.TaggedError<StagedLockfileVerificationError>()(
  "StagedLockfileVerificationError",
  {
    packageKey: Schema.String,
  },
) {
  override get message(): string {
    return `[lockfile-verify] Staged package ${this.packageKey} is NOT pinned in root pnpm-lock.yaml (offline frozen-lockfile violation).`;
  }
}

const decodeStagedPackageNameVersion = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      version: Schema.optional(Schema.String),
    }),
  ),
);

/** Parse exact locked package versions from root pnpm-lock.yaml and merge into staged overrides so cold CI installs never drift. */
export const buildLockfilePinnedOverrides = Effect.fn("buildLockfilePinnedOverrides")(function* (
  repoRoot: string,
  baseOverrides: Readonly<Record<string, string>> | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockText = yield* fs.readFileString(path.join(repoRoot, "pnpm-lock.yaml"));

  const versionsByName = new Map<string, Set<string>>();
  let inPackages = false;
  for (const rawLine of lockText.split(/\r?\n/)) {
    if (rawLine === "packages:") {
      inPackages = true;
      continue;
    }
    if (inPackages && rawLine.length > 0 && !rawLine.startsWith(" ")) {
      inPackages = false;
      continue;
    }
    if (!inPackages) continue;
    const match = /^  ['"]?((?:@[^/\s'"]+\/)?[^@\s'"]+)@([^\s'":(]+)/.exec(rawLine);
    if (!match?.[1] || !match[2]) continue;
    const [, name, version] = match;
    if (name.startsWith("@t3tools/") || name.startsWith("@pnpm/exe")) continue;
    let set = versionsByName.get(name);
    if (!set) {
      set = new Set<string>();
      versionsByName.set(name, set);
    }
    set.add(version);
  }

  const merged: Record<string, string> = {};
  for (const [name, versions] of versionsByName) {
    if (versions.size === 1) {
      merged[name] = [...versions][0]!;
    } else {
      const byCompatRange = new Map<string, Set<string>>();
      for (const v of versions) {
        const m = /^(\d+)\.(\d+)\./.exec(v);
        if (!m) continue;
        const range = m[1] === "0" ? `^0.${m[2]}.0` : `^${m[1]}.0.0`;
        let bucket = byCompatRange.get(range);
        if (!bucket) {
          bucket = new Set<string>();
          byCompatRange.set(range, bucket);
        }
        bucket.add(v);
      }
      for (const [range, bucket] of byCompatRange) {
        const sorted = [...bucket].sort();
        const pinned = sorted[sorted.length - 1];
        if (pinned) {
          merged[`${name}@${range}`] = pinned;
        }
      }
    }
  }
  if (baseOverrides) {
    for (const [key, value] of Object.entries(baseOverrides)) {
      merged[key] = value;
    }
  }
  return merged;
});

/** Verify every staged package version under node_modules matches root pnpm-lock.yaml (fails closed on drift). */
export const verifyStagedNodeModulesAgainstLockfile = Effect.fn(
  "verifyStagedNodeModulesAgainstLockfile",
)(function* (repoRoot: string, nodeModulesDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockfilePath = path.join(repoRoot, "pnpm-lock.yaml");
  const lockText = yield* fs.readFileString(lockfilePath);

  const lockedPackages = new Set<string>();
  let inPackages = false;
  for (const rawLine of lockText.split(/\r?\n/)) {
    if (rawLine === "packages:") {
      inPackages = true;
      continue;
    }
    if (inPackages && rawLine.length > 0 && !rawLine.startsWith(" ")) {
      inPackages = false;
      continue;
    }
    if (!inPackages) continue;
    const match = /^  ['"]?((?:@[^/\s'"]+\/)?[^@\s'"]+@[^'":(\s]+)/.exec(rawLine);
    if (match?.[1]) {
      lockedPackages.add(match[1]);
    }
  }

  const checkPackageDir = Effect.fn("verifyStagedNodeModulesAgainstLockfile.checkPackageDir")(
    function* (pkgDir: string) {
      const manifestPath = path.join(pkgDir, "package.json");
      if (!(yield* fs.exists(manifestPath).pipe(Effect.orElseSucceed(() => false)))) return;
      const raw = yield* fs.readFileString(manifestPath);
      const parsed = yield* decodeStagedPackageNameVersion(raw).pipe(
        Effect.orElseSucceed(() => ({ name: undefined, version: undefined })),
      );
      if (!parsed.name || !parsed.version) return;
      if (parsed.name.startsWith("@t3tools/")) return;
      const key = `${parsed.name}@${parsed.version}`;
      if (!lockedPackages.has(key)) {
        return yield* new StagedLockfileVerificationError({ packageKey: key });
      }
    },
  );

  const queue: string[] = [nodeModulesDir];
  while (queue.length > 0) {
    const dir = queue.pop()!;
    if (!(yield* fs.exists(dir))) continue;
    const entries = yield* fs.readDirectory(dir);
    for (const entry of entries) {
      if (
        entry === ".bin" ||
        entry === ".modules.yaml" ||
        entry === ".pnpm-workspace-state-v1.json"
      ) {
        continue;
      }
      const full = path.join(dir, entry);
      const stat = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => undefined));
      if (!stat || stat.type !== "Directory") continue;
      if (entry === ".pnpm") {
        const storeEntries = yield* fs.readDirectory(full);
        for (const storeEntry of storeEntries) {
          const innerNm = path.join(full, storeEntry, "node_modules");
          if (yield* fs.exists(innerNm).pipe(Effect.orElseSucceed(() => false))) {
            queue.push(innerNm);
          }
        }
        continue;
      }
      if (entry.startsWith("@")) {
        const scopedEntries = yield* fs.readDirectory(full);
        for (const scoped of scopedEntries) {
          yield* checkPackageDir(path.join(full, scoped));
        }
      } else {
        yield* checkPackageDir(full);
      }
    }
  }
});

function getPatchedDependencyPackageName(patchKey: string): string {
  const versionSeparator = patchKey.lastIndexOf("@");
  return versionSeparator > 0 ? patchKey.slice(0, versionSeparator) : patchKey;
}

export function createStagePatchedDependencies(
  patchedDependencies: Record<string, string>,
  dependencies: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(patchedDependencies).filter(([patchKey]) =>
      Object.hasOwn(dependencies, getPatchedDependencyPackageName(patchKey)),
    ),
  );
}
