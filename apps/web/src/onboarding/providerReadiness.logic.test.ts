import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  getOnboardingProviderState,
  resolveOnboardingProviderLoginCommand,
} from "./providerReadiness.logic";

const readyCodex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-08-23T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("getOnboardingProviderState", () => {
  it.each(["codex", "claudeAgent"])(
    "keeps local %s availability separate from sign-in",
    (driver) => {
      const cli = { ...readyCodex, driver: ProviderDriverKind.make(driver) };
      expect(getOnboardingProviderState(cli)).toBe("unchecked");
      expect(getOnboardingProviderState({ ...cli, auth: { status: "authenticated" } })).toBe(
        "ready",
      );
      expect(getOnboardingProviderState({ ...cli, auth: { status: "unauthenticated" } })).toBe(
        "signIn",
      );
    },
  );

  it("preserves readiness for drivers without a sign-in check", () => {
    expect(
      getOnboardingProviderState({ ...readyCodex, driver: ProviderDriverKind.make("acpRegistry") }),
    ).toBe("ready");
  });

  it("treats authenticated providers as ready only when their provider status is ready", () => {
    expect(getOnboardingProviderState({ ...readyCodex, auth: { status: "authenticated" } })).toBe(
      "ready",
    );
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "error",
      }),
    ).toBe("attention");
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        auth: { status: "authenticated" },
        status: "warning",
      }),
    ).toBe("attention");
  });

  it("offers sign-in only when the server reports an authentication failure", () => {
    expect(
      getOnboardingProviderState({
        ...readyCodex,
        status: "error",
        auth: { status: "unauthenticated" },
      }),
    ).toBe("signIn");
    expect(getOnboardingProviderState({ ...readyCodex, status: "error" })).toBe("attention");
    expect(getOnboardingProviderState({ ...readyCodex, status: "warning" })).toBe("attention");
  });

  it("offers installation only when an enabled provider is missing", () => {
    expect(getOnboardingProviderState({ ...readyCodex, installed: false, status: "error" })).toBe(
      "install",
    );
  });
});

describe("resolveOnboardingProviderLoginCommand", () => {
  it.each(["claudeAgent", "codex"])("rejects terminal controls in a %s binary path", (driver) => {
    const instanceId = ProviderInstanceId.make(driver);
    const provider = { ...readyCodex, instanceId, driver: ProviderDriverKind.make(driver) };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: provider.driver, config: { binaryPath: "path\nname" } },
      },
    };
    expect(resolveOnboardingProviderLoginCommand(provider, settings, "darwin")).toBeNull();
  });

  it("quotes a Codex path with spaces for PowerShell", () => {
    expect(
      resolveOnboardingProviderLoginCommand(
        readyCodex,
        {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: {
                binaryPath: "C:\\Program Files\\Codex & Tools\\codex.exe",
              },
            },
          },
        },
        "windows",
      ),
    ).toBe("& 'C:\\Program Files\\Codex & Tools\\codex.exe' login");
  });

  it("prefixes isolated CLAUDE_CONFIG_DIR and CODEX_HOME from continuation keys on POSIX", () => {
    const claude: ServerProvider = {
      ...readyCodex,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      continuation: { groupKey: "claude:home:/tmp/n8gnull-home/providers/claude" },
    };
    const codex: ServerProvider = {
      ...readyCodex,
      continuation: { groupKey: "codex:home:/tmp/n8gnull home/providers/codex" },
    };

    expect(resolveOnboardingProviderLoginCommand(claude, DEFAULT_SERVER_SETTINGS, "darwin")).toBe(
      "CLAUDE_CONFIG_DIR=/tmp/n8gnull-home/providers/claude claude auth login",
    );
    expect(resolveOnboardingProviderLoginCommand(codex, DEFAULT_SERVER_SETTINGS, "darwin")).toBe(
      "CODEX_HOME='/tmp/n8gnull home/providers/codex' codex login",
    );
  });

  it("omits CLAUDE_CONFIG_DIR prefix when continuation groupKey has no isolated home prefix", () => {
    const claudeWithoutHomeKey: ServerProvider = {
      ...readyCodex,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      continuation: { groupKey: "claude:instance:custom" },
    };

    expect(
      resolveOnboardingProviderLoginCommand(
        claudeWithoutHomeKey,
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toBe("claude auth login");
  });

  it("prefers Codex shadowHomePath and formats PowerShell env prefixes on Windows", () => {
    const codex: ServerProvider = {
      ...readyCodex,
      continuation: { groupKey: "codex:home:/shared/codex" },
      runtimePaths: {
        homePath: "C:\\Users\\dev\\.n8gnull\\providers\\codex",
        shadowHomePath: "C:\\Users\\dev's\\.n8gnull\\providers\\codex-work",
      },
    };

    expect(resolveOnboardingProviderLoginCommand(codex, DEFAULT_SERVER_SETTINGS, "windows")).toBe(
      "$env:CODEX_HOME='C:\\Users\\dev''s\\.n8gnull\\providers\\codex-work'; codex login",
    );
  });

  it("preserves tilde expansion and rejects control characters in isolated home paths", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { homePath: "~/my codex/home" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: "/tmp/bad\nrm -rf /" },
        },
      },
    };
    const claude: ServerProvider = {
      ...readyCodex,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
    };

    expect(resolveOnboardingProviderLoginCommand(readyCodex, settings, "linux")).toBe(
      "CODEX_HOME=~/'my codex/home' codex login",
    );
    expect(resolveOnboardingProviderLoginCommand(claude, settings, "linux")).toBe(
      "claude auth login",
    );
  });

  it("prefixes isolated HOME alongside CLAUDE_CONFIG_DIR on macOS when isolatedHomePath is provided", () => {
    const isolatedClaudeWithHome: ServerProvider = {
      ...readyCodex,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      runtimePaths: {
        homePath: "/tmp/example/.n8gnull/providers/claude",
        shadowHomePath: null,
        isolatedHomePath: "/tmp/example/.n8gnull/providers/claude/home",
      },
    };
    expect(
      resolveOnboardingProviderLoginCommand(
        isolatedClaudeWithHome,
        DEFAULT_SERVER_SETTINGS,
        "darwin",
      ),
    ).toBe(
      "HOME=/tmp/example/.n8gnull/providers/claude/home CLAUDE_CONFIG_DIR=/tmp/example/.n8gnull/providers/claude claude auth login",
    );
    expect(
      resolveOnboardingProviderLoginCommand(
        isolatedClaudeWithHome,
        DEFAULT_SERVER_SETTINGS,
        "linux",
      ),
    ).toBe("CLAUDE_CONFIG_DIR=/tmp/example/.n8gnull/providers/claude claude auth login");
  });
});
