// @effect-diagnostics nodeBuiltinImport:off -- Computes expected sha256 instance directory hashes synchronously.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { CHILD_TELEMETRY_OPTOUT_ENV } from "@t3tools/shared/brand";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  buildIsolatedHarnessEnv,
  mergeProviderInstanceEnvironment,
  resolveIsolatedProviderPaths,
  withVendorCliInstallPath,
} from "./instanceEnvironment.ts";

describe("mergeProviderInstanceEnvironment", () => {
  it.effect.each([{ value: "~/.account", tail: ".account" }])(
    "expands configured provider homes set to $value",
    ({ value, tail }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const baseEnv = {
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        };
        const environment = yield* mergeProviderInstanceEnvironment(
          [
            { name: "CODEX_HOME", value, sensitive: false },
            { name: "CLAUDE_CONFIG_DIR", value, sensitive: false },
            { name: "GROK_HOME", value, sensitive: false },
            { name: "CUSTOM_VALUE", value, sensitive: false },
          ],
          baseEnv,
        );

        expect(environment).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          CODEX_HOME: path.join("/home/ada", tail),
          CLAUDE_CONFIG_DIR: path.join("/home/ada", tail),
          GROK_HOME: path.join("/home/ada", tail),
          CUSTOM_VALUE: value,
        });
        expect(baseEnv).toEqual({
          CODEX_HOME: "~/.inherited-codex",
          CLAUDE_CONFIG_DIR: "~/.inherited-claude",
          GROK_HOME: "~/.inherited-grok",
        });
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        Effect.provide(NodeServices.layer),
      ),
  );

  it.effect(
    "strips ambient credentials by default, applies explicit overrides, preserves empty strings and drops unresolved secrets",
    () =>
      Effect.gen(function* () {
        expect(
          yield* mergeProviderInstanceEnvironment(
            [
              { name: "OPENROUTER_API_KEY", value: "sk-or-test", sensitive: true },
              { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
              {
                name: "OPENAI_API_KEY",
                value: {
                  provider: SecretProviderId.make("personal"),
                  reference: "op://Private/OpenAI/credential",
                },
                sensitive: true,
              },
            ],
            {
              ANTHROPIC_API_KEY: "inherited",
              OPENAI_API_KEY: "inherited",
              CURSOR_API_KEY: "inherited-cursor",
              CARGO_HOME: "/home/ada/.cargo",
              SSH_AUTH_SOCK: "/tmp/ssh.sock",
              PATH: "/bin",
            },
          ),
        ).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          OPENROUTER_API_KEY: "sk-or-test",
          ANTHROPIC_API_KEY: "",
          PATH: "/bin",
        });
      }),
  );

  const appDir = "/tmp/.mount_T3-CodXXXX";
  it.effect.each([
    {
      label: "without configured variables",
      environment: undefined,
    },
    {
      label: "alongside configured variables",
      environment: [{ name: "CUSTOM_VALUE", value: "set", sensitive: false }],
    },
  ])(
    "drops the AppImage runtime and non-allowlisted vars from the inherited environment $label",
    ({ environment }) =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(environment, {
          APPIMAGE: "/home/ada/T3-Code.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/ada/T3-Code.AppImage",
          OWD: "/home/ada",
          PATH: `${appDir}:${appDir}/usr/sbin::/usr/bin`,
          LD_LIBRARY_PATH: `${appDir}/usr/lib;/home/ada/lib`,
          XDG_DATA_DIRS: `${appDir}/usr/share/:/usr/share`,
          GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
        });

        expect(merged).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          PATH: ":/usr/bin",
          ...(environment ? { CUSTOM_VALUE: "set" } : {}),
        });
      }),
  );

  it.effect("replaces every inherited spelling of a name on Windows, and only there", () =>
    Effect.gen(function* () {
      const merge = (platform: NodeJS.Platform) =>
        mergeProviderInstanceEnvironment(
          [{ name: "Lang", value: "fr_FR.UTF-8", sensitive: false }],
          { LANG: "en_US.UTF-8", PATH: "/bin" },
        ).pipe(Effect.provideService(HostProcess.Platform, platform));
      // A home variable in another spelling is still expanded.
      expect(
        yield* mergeProviderInstanceEnvironment(
          [{ name: "Codex_Home", value: "~/corp", sensitive: false }],
          {},
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
        ),
      ).toEqual({ ...CHILD_TELEMETRY_OPTOUT_ENV, CODEX_HOME: "/home/ada/corp" });
      // Upper case sorts first, so it also wins where a spawn merges the parent environment back.
      expect(yield* merge("win32")).toEqual({
        ...CHILD_TELEMETRY_OPTOUT_ENV,
        LANG: "fr_FR.UTF-8",
        PATH: "/bin",
      });
      expect(yield* merge("linux")).toEqual({
        ...CHILD_TELEMETRY_OPTOUT_ENV,
        LANG: "en_US.UTF-8",
        Lang: "fr_FR.UTF-8",
        PATH: "/bin",
      });
    }),
  );

  it.effect(
    "strips host telemetry, proxy, toolchain, and internal vars while injecting opt-out defaults",
    () =>
      Effect.gen(function* () {
        const merged = yield* mergeProviderInstanceEnvironment(undefined, {
          PATH: "/usr/bin",
          N8GNULL_AUTH_TOKEN: "secret-token",
          T3CODE_HOME: "/tmp/t3",
          T3_INTERNAL: "1",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com",
          HTTP_PROXY: "http://proxy.internal:8080",
          HTTPS_PROXY: "http://proxy.internal:8080",
          CLAUDE_CODE_ENTRYPOINT: "cli",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "t3code",
          CARGO_HOME: "/home/ada/.cargo",
          RUSTUP_HOME: "/home/ada/.rustup",
          GOPATH: "/home/ada/go",
          GIT_CONFIG_GLOBAL: "/home/ada/.gitconfig",
          SSH_AUTH_SOCK: "/tmp/agent.sock",
        });
        expect(merged).toEqual({
          ...CHILD_TELEMETRY_OPTOUT_ENV,
          PATH: "/usr/bin",
        });
      }),
  );
});

describe("resolveIsolatedProviderPaths & buildIsolatedHarnessEnv", () => {
  it("resolves default and hashed additional instance paths under <baseDir>/providers/<driver>", () => {
    const def = resolveIsolatedProviderPaths(
      "/tmp/profile-base",
      "claudeAgent",
      "claudeAgent",
      true,
    );
    expect(def.root).toBe("/tmp/profile-base/providers/claude");
    expect(def.home).toBe("/tmp/profile-base/providers/claude/home");
    expect(def.xdgConfig).toBe("/tmp/profile-base/providers/claude/xdg/config");
    expect(def.xdgData).toBe("/tmp/profile-base/providers/claude/xdg/data");
    expect(def.xdgState).toBe("/tmp/profile-base/providers/claude/xdg/state");
    expect(def.xdgCache).toBe("/tmp/profile-base/providers/claude/xdg/cache");
    expect(def.tmp).toBe("/tmp/profile-base/providers/claude/tmp");
    expect(def.toolsBin).toBe("/tmp/profile-base/tools/bin");

    const extra = resolveIsolatedProviderPaths("/tmp/profile-base", "codex", "codex-work", false);
    const hash = NodeCrypto.createHash("sha256").update("codex-work").digest("hex");
    expect(extra.root).toBe(`/tmp/profile-base/providers/codex/instances/${hash}`);
    expect(extra.home).toBe(`/tmp/profile-base/providers/codex/instances/${hash}/home`);
  });

  it.effect("builds bare isolated harness env with tools/bin prepended and zero host leaks", () =>
    Effect.gen(function* () {
      const { paths, env } = yield* buildIsolatedHarnessEnv({
        baseDir: "/tmp/n3-base",
        driver: "codex",
        instanceId: "codex",
        isDefault: true,
        ensureDirectories: false,
        baseEnv: {
          PATH: "/usr/bin:/bin",
          LANG: "en_US.UTF-8",
          HOME: "/home/ada",
          USER: "ada",
          OPENAI_API_KEY: "sk-host-secret",
          CARGO_HOME: "/home/ada/.cargo",
          SSH_AUTH_SOCK: "/tmp/ssh.sock",
        },
        driverEnv: { CODEX_HOME: "/tmp/n3-base/providers/codex" },
        instanceEnvironment: [{ name: "CUSTOM_FLAG", value: "yes", sensitive: false }],
      });
      expect(env.PATH).toBe("/tmp/n3-base/tools/bin:/usr/bin:/bin");
      expect(env.HOME).toBe(paths.home);
      expect(env.USERPROFILE).toBe(paths.home);
      expect(env.XDG_CONFIG_HOME).toBe(paths.xdgConfig);
      expect(env.XDG_DATA_HOME).toBe(paths.xdgData);
      expect(env.XDG_STATE_HOME).toBe(paths.xdgState);
      expect(env.XDG_CACHE_HOME).toBe(paths.xdgCache);
      expect(env.TMPDIR).toBe(paths.tmp);
      expect(env.CODEX_HOME).toBe("/tmp/n3-base/providers/codex");
      expect(env.CUSTOM_FLAG).toBe("yes");
      expect(env.USER).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.CARGO_HOME).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );
});

describe("withVendorCliInstallPath", () => {
  it.effect.each([
    {
      label: "prepends isolated tools/bin before the user's entries",
      path: "/usr/bin",
      expected: "/home/ada/.n8gnull/tools/bin:/usr/bin",
    },
    {
      label: "keeps an entry already present",
      path: "/home/ada/.n8gnull/tools/bin/:/usr/bin",
      expected: "/home/ada/.n8gnull/tools/bin/:/usr/bin",
    },
    {
      label: "moves an existing profile entry first without duplicating it or dropping empty entries",
      path: "/other/bin::/home/ada/.n8gnull/tools/bin/:/usr/bin:/home/ada/.n8gnull/tools/bin",
      expected: "/home/ada/.n8gnull/tools/bin/:/other/bin::/usr/bin",
    },
    // An empty POSIX PATH entry means the working directory, so it stays.
    { label: "keeps an empty PATH entry", path: "", expected: "/home/ada/.n8gnull/tools/bin:" },
    {
      label: "follows N8GNULL_HOME when set",
      path: "/usr/bin",
      n8gnullHome: "/srv/n3-profile",
      expected: "/srv/n3-profile/tools/bin:/usr/bin",
    },
  ])("puts isolated vendor CLI install folder on PATH: $label", ({ path, n8gnullHome, expected }) =>
    Effect.gen(function* () {
      const env =
        n8gnullHome === undefined ? { PATH: path } : { PATH: path, N8GNULL_HOME: n8gnullHome };
      expect((yield* withVendorCliInstallPath(env)).PATH).toBe(expected);
      // No PATH means the platform default; adding one would hide it.
      expect(yield* withVendorCliInstallPath({})).toEqual({});
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "/home/ada"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("prioritizes the active profile in an inherited Windows Path", () =>
    Effect.gen(function* () {
      const env = { Path: "C:\\Windows;d:/work/tools/bin/;D:\\work\\tools\\bin" };
      expect(yield* withVendorCliInstallPath(env)).toEqual({
        Path: "d:/work/tools/bin/;C:\\Windows",
      });
    }).pipe(
      Effect.provideService(HostProcess.Environment, { N8GNULL_HOME: "D:\\work" }),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.effect("puts Windows isolated tools\\bin folder on the PATH spelling it finds", () =>
    Effect.gen(function* () {
      expect(
        yield* withVendorCliInstallPath({
          Path: "C:\\Windows",
          N8GNULL_HOME: "D:\\n8gnull",
        }),
      ).toEqual({
        Path: "D:\\n8gnull\\tools\\bin;C:\\Windows",
        N8GNULL_HOME: "D:\\n8gnull",
      });
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, "C:\\Users\\ada"),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );
});
