import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { enrichProviderSnapshotWithVersionAdvisory } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as Sink from "effect/Sink";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeClaudeMaintenanceResolution } from "./ClaudeMaintenance.ts";

const snapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.1.314",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-31T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const fixture = Effect.fn("ClaudeMaintenance.test.fixture")(function* (
  install: "native" | "xdgNative" | "npm" | "wrapper" = "native",
  platform: NodeJS.Platform = "linux",
  programFiles?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped();
  const binaryPath =
    install === "npm"
      ? path.join(directory, "lib/node_modules/@anthropic-ai/claude-code/cli.js")
      : path.join(directory, ".local/bin", platform === "win32" ? "claude.exe" : "claude");
  // Unix native installs link the launcher to a versioned binary; Windows places a real .exe.
  const realBinaryPath =
    install === "native" && platform !== "win32"
      ? path.join(directory, ".local/share/claude/versions/2.1.314")
      : install === "xdgNative"
        ? path.join(directory, "xdg/data/claude/versions/2.1.314")
        : binaryPath;
  yield* fs.makeDirectory(path.dirname(realBinaryPath), { recursive: true });
  yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
  yield* fs.chmod(realBinaryPath, 0o755);
  if (realBinaryPath !== binaryPath) {
    yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
    yield* fs.symlink(realBinaryPath, binaryPath);
  }
  const configDirectory = path.join(directory, "config");
  yield* fs.makeDirectory(configDirectory);
  const settingsPath = path.join(configDirectory, "settings.json");
  const managed = new Map<string, string>();
  const managedDirectory =
    platform === "win32"
      ? `${programFiles ?? "C:/Program Files"}/ClaudeCode`
      : platform === "darwin"
        ? "/Library/Application Support/ClaudeCode"
        : "/etc/claude-code";
  const npmPath = path.join(directory, "bin/npm");
  if (install === "npm") {
    yield* fs.makeDirectory(path.dirname(npmPath), { recursive: true });
    yield* fs.writeFileString(npmPath, "#!/bin/sh\n");
    yield* fs.chmod(npmPath, 0o755);
  }
  const npmProbes: Array<ReadonlyArray<string>> = [];
  let installationReads = 0;
  const testFs = FileSystem.makeNoop({
    ...fs,
    realPath: (file) => {
      if (file === binaryPath) installationReads++;
      return fs.realPath(file);
    },
    readFileString: (file, ...args) =>
      file.replaceAll("\\", "/").startsWith(`${managedDirectory}/`)
        ? managed.has(file.replaceAll("\\", "/"))
          ? Effect.succeed(managed.get(file.replaceAll("\\", "/"))!)
          : fs.readFileString(path.join(directory, "missing"))
        : fs.readFileString(file, ...args),
    readDirectory: (file) =>
      file.replaceAll("\\", "/") === `${managedDirectory}/managed-settings.d`
        ? Effect.succeed(
            [...managed.keys()]
              .filter((key) => key.includes("/managed-settings.d/"))
              .map((key) => path.basename(key)),
          )
        : fs.readDirectory(file),
  });
  return {
    directory,
    fs,
    managed,
    managedDirectory,
    settingsPath,
    npmProbes,
    installationReads: () => installationReads,
    makeResolution: makeClaudeMaintenanceResolution({
      binaryPath,
      env: { PATH: install === "npm" ? path.dirname(npmPath) : "" },
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || command.command !== npmPath) {
            return Effect.die("version checks may only ask npm");
          }
          npmProbes.push(command.args.map(String));
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(JSON.stringify({ "@anthropic-ai/claude-code": { latest: "2.1.316" } })),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, testFs),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        CLAUDE_CONFIG_DIR: configDirectory,
        ...(programFiles ? { PROGRAMFILES: programFiles } : {}),
      }),
    ),
  };
});

it.layer(NodeServices.layer)("ClaudeMaintenance", (it) => {
  // The fork strips update traffic from all Claude installations. In particular,
  // upstream channel settings must never opt us back into vendor or npm probes.
  it.effect.each([
    { install: "native", channel: "stable" },
    { install: "native", channel: "latest" },
    { install: "native", channel: undefined },
    { install: "xdgNative", channel: "latest" },
    { install: "wrapper", channel: "stable" },
    { install: "npm", channel: "stable" },
  ] as const)("keeps $install installation checks offline with channel $channel", (row) =>
    Effect.gen(function* () {
      const f = yield* fixture(row.install);
      if (row.channel) {
        yield* f.fs.writeFileString(
          f.settingsPath,
          JSON.stringify({ autoUpdatesChannel: row.channel }),
        );
      }
      const client = HttpClient.make(() => Effect.die("unexpected Claude update request"));
      const resolve = yield* f.makeResolution.pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      const versions = yield* ProviderLatestVersions.make();
      for (const enabled of [false, true]) {
        const capabilities = yield* resolve();
        expect(capabilities.lookupLatestVersion).toBeUndefined();
        expect(capabilities.latestVersion).toBeNull();
        const provider = yield* enrichProviderSnapshotWithVersionAdvisory(snapshot, capabilities, {
          enableProviderUpdateChecks: enabled,
        }).pipe(
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, versions),
          Effect.provideService(HttpClient.HttpClient, client),
        );
        expect(provider.versionAdvisory).toMatchObject({
          status: "unknown",
          currentVersion: snapshot.version,
          latestVersion: null,
        });
      }
      expect(f.npmProbes).toEqual([]);
    }),
  );
});
