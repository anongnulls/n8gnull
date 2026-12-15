import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings as ContractServerSettings,
} from "@t3tools/contracts";
import {
  buildIsolatedHarnessEnv,
  resolveIsolatedProviderPaths,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { discoverCursorSkills } from "../../../../packages/provider-cursor/src/server/skills.ts";
import { cursorWorkspaceMcpServers } from "../../../../packages/provider-cursor/src/server/workspaceMcpServers.ts";
import { discoverFxSkills } from "../../../../packages/provider-fx/src/server/skills.ts";
import { openCodeUsageReader } from "../../../../packages/provider-opencode/src/server/usage.ts";
import { piUsageReader } from "../../../../packages/provider-pi/src/server/usage.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isAmbientAuthAllowed } from "@t3tools/shared/brand";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import {
  antigravityUsageEnvironment,
  buildAntigravityAcpSpawnInput,
} from "./antigravityAuthSupport.ts";
import { mergeClaudeProcessEnvironment } from "./Drivers/ClaudeHome.ts";
import { discoverClaudeSkills } from "./Drivers/ClaudeSkills.ts";

const SENTINEL_AUTH_ENV: Readonly<Record<string, string>> = {
  OPENAI_API_KEY: "sk-sentinel-openai",
  ANTHROPIC_API_KEY: "sk-ant-sentinel-anthropic",
  ANTHROPIC_AUTH_TOKEN: "sentinel-anthropic-auth-token",
  CLAUDE_CODE_OAUTH_TOKEN: "sentinel-claude-oauth",
  GEMINI_API_KEY: "sentinel-gemini-key",
  GOOGLE_API_KEY: "sentinel-google-api-key",
  CURSOR_API_KEY: "sentinel-cursor-key",
  COPILOT_GITHUB_TOKEN: "ghu_sentinel_copilot_token",
  KIRO_API_KEY: "sentinel-kiro-key",
  XAI_API_KEY: "sentinel-xai-key",
  HF_TOKEN: "hf_sentinel_token",
  AWS_PROFILE: "sentinel-aws-profile",
  AWS_ACCESS_KEY_ID: "AKIASENTINELACCESSKEY",
  AWS_SECRET_ACCESS_KEY: "sentinel-aws-secret",
  AZURE_OPENAI_API_KEY: "sentinel-azure-openai-key",
  AZURE_CLIENT_SECRET: "sentinel-azure-client-secret",
  AZURE_TENANT_ID: "sentinel-azure-tenant-id",
  GOOGLE_CLOUD_PROJECT: "sentinel-gcp-project",
  GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sentinel-gcp-creds.json",
};

const SENTINEL_TOOLCHAIN_ENV: Readonly<Record<string, string>> = {
  CARGO_HOME: "/tmp/sentinel-cargo",
  RUSTUP_HOME: "/tmp/sentinel-rustup",
  GOPATH: "/tmp/sentinel-go",
  SSH_AUTH_SOCK: "/tmp/sentinel-ssh.sock",
  GIT_CONFIG_GLOBAL: "/tmp/sentinel.gitconfig",
  CLAUDE_CONFIG_DIR: "/tmp/sentinel-host-claude",
  CODEX_HOME: "/tmp/sentinel-host-codex",
  PI_CODING_AGENT_DIR: "/tmp/sentinel-host-pi",
  OPENCODE_DATA_DIR: "/tmp/sentinel-host-opencode",
  FX_HOME: "/tmp/sentinel-host-fx",
  MUSE_HOME: "/tmp/sentinel-host-muse",
  KIMI_CODE_HOME: "/tmp/sentinel-host-kimi",
};

const ALL_TEN_DRIVERS = [
  { driver: "codex", defaultId: "codex", extraId: "codex-work", preserveMacOsUser: false },
  {
    driver: "claudeAgent",
    defaultId: "claudeAgent",
    extraId: "claude-work",
    preserveMacOsUser: true,
  },
  {
    driver: "antigravity",
    defaultId: "antigravity",
    extraId: "antigravity-work",
    preserveMacOsUser: false,
  },
  { driver: "cursor", defaultId: "cursor", extraId: "cursor-work", preserveMacOsUser: false },
  { driver: "opencode", defaultId: "opencode", extraId: "opencode-work", preserveMacOsUser: false },
  { driver: "pi", defaultId: "pi", extraId: "pi-work", preserveMacOsUser: false },
  { driver: "muse", defaultId: "muse", extraId: "muse-work", preserveMacOsUser: false },
  { driver: "kiro", defaultId: "kiro", extraId: "kiro-work", preserveMacOsUser: false },
  { driver: "fx", defaultId: "fx", extraId: "fx-work", preserveMacOsUser: false },
  {
    driver: "acp-kimi-code",
    defaultId: "acp-kimi-code",
    extraId: "acp-kimi-work",
    preserveMacOsUser: false,
  },
] as const;

const writeSentinelFile = Effect.fn("writeSentinelFile")(function* (
  filePath: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs.writeFileString(filePath, contents);
});

describe("Harness home and ambient-auth sentinel isolation", () => {
  it.effect("isolates all 10 built-in drivers from host env sentinels and host HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fakeHostHome = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-fake-host-" });
      const forkHome = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-fork-home-" });
      const hostEnv: NodeJS.ProcessEnv = {
        HOME: fakeHostHome,
        USERPROFILE: fakeHostHome,
        USER: "sentinel-user",
        LOGNAME: "sentinel-user",
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        TERM: "xterm-256color",
        XDG_CONFIG_HOME: path.join(fakeHostHome, ".config"),
        XDG_DATA_HOME: path.join(fakeHostHome, ".local", "share"),
        XDG_STATE_HOME: path.join(fakeHostHome, ".local", "state"),
        XDG_CACHE_HOME: path.join(fakeHostHome, ".cache"),
        ...SENTINEL_AUTH_ENV,
        ...SENTINEL_TOOLCHAIN_ENV,
      };

      expect(isAmbientAuthAllowed(hostEnv)).toBe(false);

      for (const spec of ALL_TEN_DRIVERS) {
        for (const isDefault of [true, false]) {
          const instanceId = isDefault ? spec.defaultId : spec.extraId;
          const result = yield* buildIsolatedHarnessEnv({
            baseDir: forkHome,
            driver: spec.driver,
            instanceId,
            isDefault,
            baseEnv: hostEnv,
            preserveMacOsUser: spec.preserveMacOsUser,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
            Effect.provideService(HostProcess.Environment, hostEnv),
            Effect.provideService(HostProcess.Platform, "darwin"),
          );

          expect(result.env.HOME).toBe(result.paths.home);
          expect(result.env.USERPROFILE).toBe(result.paths.home);
          expect(result.env.HOME?.startsWith(path.join(forkHome, "providers"))).toBe(true);
          expect(result.env.HOME).not.toBe(fakeHostHome);
          expect(result.env.XDG_CONFIG_HOME).toBe(result.paths.xdgConfig);
          expect(result.env.XDG_DATA_HOME).toBe(result.paths.xdgData);
          expect(result.env.XDG_STATE_HOME).toBe(result.paths.xdgState);
          expect(result.env.XDG_CACHE_HOME).toBe(result.paths.xdgCache);
          expect(result.env.TMPDIR).toBe(result.paths.tmp);
          expect(result.env.PATH?.startsWith(`${path.join(forkHome, "tools", "bin")}:`)).toBe(true);

          if (spec.preserveMacOsUser) {
            expect(result.env.USER).toBe("sentinel-user");
          } else {
            expect(result.env.USER).toBeUndefined();
            expect(result.env.LOGNAME).toBeUndefined();
          }

          for (const key of Object.keys(SENTINEL_AUTH_ENV)) {
            expect(result.env[key], `${spec.driver} (${instanceId}) leaked ${key}`).toBeUndefined();
          }
          for (const key of Object.keys(SENTINEL_TOOLCHAIN_ENV)) {
            expect(result.env[key], `${spec.driver} (${instanceId}) leaked ${key}`).toBeUndefined();
          }
        }
      }

      // Verify Antigravity ACP and usage envs isolate HOME/XDG/GEMINI_HOME + file storage.
      const agPaths = resolveIsolatedProviderPaths(forkHome, "antigravity", "antigravity", true);
      const agSpawn = buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/local/bin/agy" },
        profile: {
          geminiHome: agPaths.root,
          acpDirectory: path.join(agPaths.root, "antigravity-acp"),
          tokenPath: path.join(agPaths.root, "antigravity-acp", "oauth_creds.json"),
          browserCommand: path.join(agPaths.root, "browser.sh"),
          platform: "darwin",
        },
        cwd: forkHome,
        baseEnv: hostEnv,
        auth: {
          authMethod: "oauth-personal",
          apiKey: "",
          gcpProject: "",
          gcpLocation: "",
        },
      });
      const agUsageEnv = antigravityUsageEnvironment(
        hostEnv,
        agPaths.home,
        undefined,
        agPaths.root,
      );
      expect(agSpawn.extendEnv).toBe(false);
      const agEnvs: ReadonlyArray<NodeJS.ProcessEnv> = [agSpawn.env ?? {}, agUsageEnv];
      for (const env of agEnvs) {
        expect(env.HOME).toBe(agPaths.home);
        expect(env.GEMINI_HOME).toBe(agPaths.root);
        expect(env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1");
        expect(env.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
        expect(env.GEMINI_API_KEY).toBeUndefined();
        expect(env.CARGO_HOME).toBeUndefined();
        expect(env.SSH_AUTH_SOCK).toBeUndefined();
      }

      // Verify Claude process env preserves macOS USER while stripping ambient auth & toolchains.
      const claudeEnv = yield* mergeClaudeProcessEnvironment(
        { homePath: "", enabled: true },
        undefined,
        { ...hostEnv, N8GNULL_HOME: forkHome },
        "claudeAgent",
      ).pipe(
        Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
        Effect.provideService(HostProcess.Environment, { ...hostEnv, N8GNULL_HOME: forkHome }),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe(
        yield* fs.realPath(path.join(forkHome, "providers", "claude")),
      );
      expect(claudeEnv.HOME).toBe(path.join(forkHome, "providers", "claude", "home"));
      expect(claudeEnv.USER).toBe("sentinel-user");
      expect(claudeEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(claudeEnv.SSH_AUTH_SOCK).toBeUndefined();
      if (HostProcess.Platform.defaultValue() === "darwin") {
        expect(
          yield* fs.exists(
            path.join(
              forkHome,
              "providers",
              "claude",
              "home",
              "Library",
              "Keychains",
              "isolated.keychain-db",
            ),
          ),
        ).toBe(true);
        expect(
          yield* fs.exists(
            path.join(
              forkHome,
              "providers",
              "claude",
              "home",
              "Library",
              "Preferences",
              "com.apple.security.plist",
            ),
          ),
        ).toBe(true);
        expect(
          yield* fs.exists(
            path.join(
              forkHome,
              "providers",
              "codex",
              "home",
              "Library",
              "Keychains",
              "isolated.keychain-db",
            ),
          ),
        ).toBe(false);
      }

      // Verify N8GNULL_ALLOW_AMBIENT_AUTH=1 restores ambient auth vars while keeping HOME/toolchains isolated.
      const ambientAllowedHostEnv: NodeJS.ProcessEnv = {
        ...hostEnv,
        N8GNULL_ALLOW_AMBIENT_AUTH: "1",
      };
      expect(isAmbientAuthAllowed(ambientAllowedHostEnv)).toBe(true);
      const optInResult = yield* buildIsolatedHarnessEnv({
        baseDir: forkHome,
        driver: "codex",
        instanceId: "codex",
        isDefault: true,
        baseEnv: ambientAllowedHostEnv,
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
        Effect.provideService(HostProcess.Environment, ambientAllowedHostEnv),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(optInResult.env.HOME).toBe(optInResult.paths.home);
      expect(optInResult.env.HOME).not.toBe(fakeHostHome);
      expect(optInResult.env.OPENAI_API_KEY).toBe("sk-sentinel-openai");
      expect(optInResult.env.ANTHROPIC_API_KEY).toBe("sk-ant-sentinel-anthropic");
      expect(optInResult.env.CURSOR_API_KEY).toBe("sentinel-cursor-key");
      expect(optInResult.env.KIRO_API_KEY).toBe("sentinel-kiro-key");
      expect(optInResult.env.CARGO_HOME).toBeUndefined();
      expect(optInResult.env.SSH_AUTH_SOCK).toBeUndefined();
      expect(optInResult.env.GIT_CONFIG_GLOBAL).toBeUndefined();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prevents AgentSessionScanner and provider skill/MCP/usage scanners from reading host sentinel dotdirs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHostHome = yield* fs.makeTempDirectoryScoped({
          prefix: "n8gnull-sentinel-host-",
        });
        const forkHome = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-sentinel-fork-" });
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-sentinel-ws-" });

        // Seed sentinel files across host dotdirs that must never be discovered.
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".codex", "auth.json"),
          JSON.stringify({ token: "sentinel-codex-auth" }),
        );
        yield* writeSentinelFile(
          path.join(
            fakeHostHome,
            ".codex",
            "sessions",
            "2026",
            "08",
            "01",
            "rollout-sentinel.jsonl",
          ),
          `${JSON.stringify({
            type: "session_meta",
            timestamp: "2026-08-01T10:00:00Z",
            payload: { id: "sentinel-codex-session", cwd: workspace },
          })}\n`,
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".claude", ".claude.json"),
          JSON.stringify({ oauthAccount: { emailAddress: "sentinel@example.test" } }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".claude", ".credentials.json"),
          JSON.stringify({ accessToken: "sentinel-claude-cred" }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".claude", "skills", "sentinel-claude-skill", "SKILL.md"),
          "---\nname: sentinel-claude-skill\ndescription: host sentinel\n---\n",
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".claude", "projects", "ws", "sentinel-claude.jsonl"),
          `${JSON.stringify({
            type: "user",
            cwd: workspace,
            sessionId: "sentinel-claude-session",
            timestamp: "2026-08-01T10:00:00Z",
            message: { role: "user", content: "host sentinel" },
          })}\n`,
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".pi", "agent", "auth.json"),
          JSON.stringify({ key: "sentinel-pi-auth" }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".pi", "agent", "sessions", "sentinel-pi.jsonl"),
          `${JSON.stringify({
            type: "session",
            id: "sentinel-pi-session",
            cwd: workspace,
            timestamp: "2026-08-01T10:00:00Z",
          })}\n`,
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".local", "share", "opencode", "auth.json"),
          JSON.stringify({ key: "sentinel-opencode-auth" }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".config", "opencode", "opencode.json"),
          JSON.stringify({ sentinel: true }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".cursor", "mcp.json"),
          JSON.stringify({
            mcpServers: {
              "sentinel-mcp": { command: "node", args: ["${workspaceFolder}/sentinel.js"] },
            },
          }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".cursor", "skills", "sentinel-cursor-skill", "SKILL.md"),
          "---\nname: sentinel-cursor-skill\ndescription: host sentinel\n---\n",
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".agents", "skills", "sentinel-agents-skill", "SKILL.md"),
          "---\nname: sentinel-agents-skill\ndescription: host sentinel\n---\n",
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".fx", "skills", "sentinel-fx-skill", "SKILL.md"),
          "---\nname: sentinel-fx-skill\ndescription: host sentinel\n---\n",
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".fx", "settings.json"),
          JSON.stringify({ providers: { sentinel: { protocol: "x" } } }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".kiro", "agents", "sentinel-agent.json"),
          JSON.stringify({ name: "sentinel-agent" }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".aws", "credentials"),
          "[default]\naws_access_key_id=AKIASENTINEL\n",
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".config", "gcloud", "application_default_credentials.json"),
          JSON.stringify({ client_id: "sentinel-gcp" }),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".azure", "accessTokens.json"),
          JSON.stringify([{ accessToken: "sentinel-azure" }]),
        );
        yield* writeSentinelFile(
          path.join(fakeHostHome, ".cache", "huggingface", "token"),
          "hf_sentinel_file_token\n",
        );

        const hostEnv: NodeJS.ProcessEnv = {
          HOME: fakeHostHome,
          N8GNULL_HOME: forkHome,
          PATH: "/usr/bin:/bin",
          ...SENTINEL_AUTH_ENV,
          ...SENTINEL_TOOLCHAIN_ENV,
        };

        // 1. Cursor skill & MCP scanners (invoked with isolated Cursor provider env).
        const cursorIsolated = yield* buildIsolatedHarnessEnv({
          baseDir: forkHome,
          driver: "cursor",
          instanceId: "cursor",
          isDefault: true,
          baseEnv: hostEnv,
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
        );
        const cursorEnv: NodeJS.ProcessEnv = {
          ...cursorIsolated.env,
          CURSOR_DATA_DIR: cursorIsolated.paths.root,
        };
        const cursorSkills = yield* discoverCursorSkills(workspace, cursorEnv);
        expect(cursorSkills).toEqual([]);
        const cursorMcp = yield* cursorWorkspaceMcpServers(workspace, cursorEnv, {
          includeProject: true,
        });
        expect(cursorMcp).toEqual({});

        // 2. fx skill scanner (invoked with isolated fx provider env).
        const fxIsolated = yield* buildIsolatedHarnessEnv({
          baseDir: forkHome,
          driver: "fx",
          instanceId: "fx",
          isDefault: true,
          baseEnv: hostEnv,
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
        );
        const fxEnv: NodeJS.ProcessEnv = {
          ...fxIsolated.env,
          FX_HOME: path.join(fxIsolated.paths.root, "fx"),
        };
        const fxSkills = yield* discoverFxSkills({ cwd: workspace, environment: fxEnv });
        expect(fxSkills).toEqual([]);

        // 3. Claude skills scanner (pointed at isolated default CLAUDE_CONFIG_DIR).
        const claudeSkills = yield* discoverClaudeSkills({ homePath: "" }, workspace, {
          CLAUDE_CONFIG_DIR: path.join(forkHome, "providers", "claude"),
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
          Effect.provideService(HostProcess.Environment, hostEnv),
        );
        expect(claudeSkills).toEqual([]);

        // 4. OpenCode usage reader default root is under <forkHome>/providers/opencode, never host ~/.local/share/opencode.
        if (openCodeUsageReader.kind !== "scan") {
          throw new Error("Expected OpenCode scan usage reader");
        }
        const openCodeSources = yield* openCodeUsageReader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("opencode"),
                config: undefined,
                environment: {},
                configured: true,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh: true,
          })
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
            Effect.provideService(HostProcess.Environment, hostEnv),
          );
        expect(
          openCodeSources.some((source) =>
            source.dir.startsWith(path.join(fakeHostHome, ".local")),
          ),
        ).toBe(false);

        // 5. Pi usage reader default root is under <forkHome>/providers/pi, never host ~/.pi/agent.
        if (piUsageReader.kind !== "transcripts") {
          throw new Error("Expected Pi transcript usage reader");
        }
        const piDirs = yield* piUsageReader
          .directories(
            {
              instanceId: ProviderInstanceId.make("pi"),
              config: undefined,
              environment: {},
              configured: true,
            },
            { awaitRefresh: true },
          )
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, fakeHostHome),
            Effect.provideService(HostProcess.Environment, hostEnv),
          );
        expect(piDirs).toEqual([
          { dir: path.join(forkHome, "providers", "pi", "agent", "sessions") },
        ]);

        // 6. AgentSessionScanner returns zero host sessions from ~/.claude, ~/.codex, ~/.pi.
        const providerInstances: ContractServerSettings["providerInstances"] = {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { homePath: "" },
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { homePath: "" },
          },
          [ProviderInstanceId.make("pi")]: {
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            config: {},
          },
        };
        const scannerLayer = AgentSessionScanner.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(workspace, forkHome),
              ServerSettings.layerTest({ providerInstances }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                listShells: () => Effect.succeed([]),
              }),
              Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
                list: () => Effect.succeed([]),
              }),
              Layer.mock(ProcessRunner.ProcessRunner)({}),
              Layer.succeed(HostProcess.HomeDirectory, fakeHostHome),
              Layer.succeed(HostProcess.Environment, hostEnv),
            ),
          ),
        );
        const scanResult = yield* Effect.gen(function* () {
          const scanner = yield* AgentSessionScanner.AgentSessionScanner;
          return yield* scanner.scan;
        }).pipe(Effect.provide(scannerLayer));
        expect(scanResult.candidates).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
