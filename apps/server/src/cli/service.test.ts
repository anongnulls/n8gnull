import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Path from "effect/Path";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { afterEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../service/bootService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { runServicePreflight } from "../service/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../service/serviceProtocol.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { serviceCommand } from "./service.ts";

afterEach(() => vi.restoreAllMocks());

const status = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/n8gnull.service",
  logPath: "/home/me/.n8gnull/userdata/logs/boot-service.log",
} as const;

const newerServiceStatus = { ...status, current: false, installedVersion: "999.0.0" };

function makeTestService(
  serviceStatus: BootService.BootServiceStatus,
  restartOutcome: "restarted" | "queued" | "skipped" = "restarted",
) {
  const installOptions: Array<Parameters<BootService.BootService["Service"]["install"]>[0]> = [];
  const restarts: Array<true> = [];
  const uninstalls: Array<true> = [];
  const service = BootService.BootService.of({
    status: Effect.succeed(serviceStatus),
    withStopped: (operation) => operation,
    restart: Effect.sync(() => {
      restarts.push(true);
      return serviceStatus.installed ? restartOutcome : "skipped";
    }),
    install: (options) =>
      Effect.sync(() => {
        installOptions.push(options);
        return {
          program: ["/test/n8gnull/runtime/versions/1.0.0/n8gnull", "__service-launcher"],
          baseDir: "/test/n8gnull",
          unitPath: serviceStatus.unitPath,
          logPath: serviceStatus.logPath,
        };
      }),
    uninstall: Effect.sync(() => {
      uninstalls.push(true);
      return serviceStatus.installed;
    }),
  });
  return { service, installOptions, restarts, uninstalls };
}

it.layer(Layer.mergeAll(NodeServices.layer, NetService.layer))("service commands", (it) => {
  it.effect("repairs the non-default profile that passed preflight in a fresh shell", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const profile = path.join(home, "custom profile");
      const databasePath = path.join(profile, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* runMigrations().pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: databasePath })),
      );
      expect(
        runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }).status,
      ).toBe("ready");
      const { service, installOptions } = makeTestService({ ...status, current: false });
      const manager = vi
        .spyOn(BootService, "layer")
        .mockReturnValue(Layer.succeed(BootService.BootService, service));
      yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "install",
        "--base-dir",
        profile,
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      );
      expect(manager).toHaveBeenCalledWith(expect.objectContaining({ baseDir: profile }));
      expect(installOptions).toHaveLength(1);
      expect(yield* fs.exists(path.join(home, ".n8gnull"))).toBe(false);
    }),
  );

  it.effect.each(
    (["install", "update"] as const).flatMap((command) => [
      {
        command,
        label: "a downgrade",
        status: newerServiceStatus,
        error: {
          _tag: "BootServiceDowngradeRefusedError",
          installedVersion: "999.0.0",
          targetVersion: packageJson.version,
        },
      },
      // This home's newer state must not ask for --allow-downgrade first.
      {
        command,
        label: "another home's service",
        status: { ...newerServiceStatus, otherBaseDir: "/srv/n8gnull" },
        error: { _tag: "BootServiceOtherBaseDirError", installedBaseDir: "/srv/n8gnull" },
      },
    ]),
  )(
    "$command refuses $label before changing the service",
    ({ command, status: serviceStatus, error: expected }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-service-cli-test-" });
        const { service, installOptions } = makeTestService(serviceStatus);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(BootService.BootService, service),
        );

        const error = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
          command,
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
          Effect.flip,
        );

        expect(error).toMatchObject(expected);
        expect(installOptions).toEqual([]);
      }),
  );

  it.effect.each([
    { label: "a new service", installed: false, env: "", expected: "N8GNULL_LAN=false\n" },
    // Services installed before N8GNULL_LAN existed keep listening on the local network.
    { label: "an older service", installed: true, env: "", expected: "" },
    {
      label: "a set host",
      installed: false,
      env: "N8GNULL_HOST=::\n",
      expected: "N8GNULL_HOST=::\n",
    },
  ])("install keeps $label off the local network only when it is new", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-service-cli-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      const { service } = makeTestService({
        ...status,
        installed: input.installed,
        current: false,
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, service),
      );

      const [lines, up] = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "install",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(
          Effect.all([TestConsole.logLines, resolveHostCliCommand("up", ["--base-dir", baseDir])]),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.expected);
      expect(lines.map(String).filter((line) => line.includes("other devices"))).toEqual(
        input.installed ? [] : [`Run \`${up.command}\` to choose how your other devices reach it.`],
      );
    }),
  );

  it.effect.each([
    { label: "this home's service", otherHome: false, unreadable: false, removed: [true] },
    { label: "another home's service", otherHome: true, unreadable: false, removed: [] },
  ])("uninstall removes only $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-service-cli-test-" });
      const { service, uninstalls } = makeTestService({
        ...status,
        installedBaseDir: input.otherHome ? "/home/me/.n8gnull" : baseDir,
        ...(input.otherHome ? { otherBaseDir: "/home/me/.n8gnull" } : {}),
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          input.unreadable
            ? {
                ...service,
                status: Effect.fail(new BootService.BootServiceInstallError({ cause: "EACCES" })),
              }
            : service,
        ),
      );

      const output = yield* Command.runWith(serviceCommand, { version: packageJson.version })([
        "uninstall",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      expect(uninstalls).toEqual(input.removed);
      expect(output).toContain(input.otherHome ? "--base-dir '/home/me/.n8gnull'" : "Removed");
    }),
  );
});
