// @effect-diagnostics nodeBuiltinImport:off - Unit test uses temporary Node OS directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { getDefaultLocalVault, resolveLocalStateHome } from "./localVault.ts";
import { sanitizeAgentChildEnv } from "../brand.ts";
import {
  getEffectivePrivacyPolicy,
  readPrivacyState,
  setDefaultPrivacyBaseDir,
  writePrivacyState,
} from "./privacyPolicy.ts";

describe("privacyPolicy + sanitizeAgentChildEnv", () => {
  const tempDirs: Array<string> = [];

  const makeTempDir = () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-privacy-policy-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    setDefaultPrivacyBaseDir(undefined);
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates pre-startup privacy settings and vault instances by home", () => {
    const home = makeTempDir();
    const upstream = NodePath.join(home, ".t3");
    const local = NodePath.join(home, ".n8gnull");
    const alternate = NodePath.join(home, "alternate");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("T3CODE_HOME", upstream);
    vi.stubEnv("N8GNULL_HOME", undefined);
    expect(resolveLocalStateHome()).toBe(local);
    writePrivacyState({ policy: { browserImportOptIn: true } });
    expect(NodeFS.existsSync(NodePath.join(local, "privacy-policy.json"))).toBe(true);
    expect(NodeFS.existsSync(upstream)).toBe(false);
    const vault = getDefaultLocalVault();
    vi.stubEnv("N8GNULL_HOME", "  ~/alternate  ");
    expect(resolveLocalStateHome()).toBe(alternate);
    expect(getDefaultLocalVault()).not.toBe(vault);
    expect(getDefaultLocalVault()).toBe(getDefaultLocalVault(alternate));
    expect(readPrivacyState().policy.browserImportOptIn).toBe(false);
    vi.stubEnv("N8GNULL_HOME", "  ");
    expect(getDefaultLocalVault()).toBe(vault);
  });

  it("resolves unified baseDir across callers after setDefaultPrivacyBaseDir", () => {
    const baseDir = makeTempDir();
    setDefaultPrivacyBaseDir(baseDir);

    writePrivacyState({ policy: { mcpCrossProjectOptIn: true } }, baseDir);

    expect(getEffectivePrivacyPolicy().mcpCrossProjectOptIn).toBe(true);
    expect(readPrivacyState().policy.mcpCrossProjectOptIn).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(baseDir, "privacy-policy.json"))).toBe(true);
  });

  it("injects full telemetry opt-outs into agent child envs unless disabled in privacy-policy.json", () => {
    const baseDir = makeTempDir();
    setDefaultPrivacyBaseDir(baseDir);

    const enabledEnv = sanitizeAgentChildEnv({
      PATH: "/usr/bin",
      N8GNULL_SECRET: "strip-me",
      T3CODE_TOKEN: "strip-me",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://strip.example.test",
    });
    expect(enabledEnv.N8GNULL_SECRET).toBeUndefined();
    expect(enabledEnv.T3CODE_TOKEN).toBeUndefined();
    expect(enabledEnv.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(enabledEnv.DO_NOT_TRACK).toBe("1");
    expect(enabledEnv.DISABLE_TELEMETRY).toBe("1");
    expect(enabledEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(enabledEnv.POSTHOG_DISABLED).toBe("1");
    expect(enabledEnv.OTEL_SDK_DISABLED).toBe("true");
    expect(enabledEnv.CODEX_DISABLE_TELEMETRY).toBe("1");

    writePrivacyState({ policy: { childTelemetryOptOut: false } }, baseDir);
    const disabledByPolicyEnv = sanitizeAgentChildEnv({ PATH: "/usr/bin" });
    expect(disabledByPolicyEnv.DO_NOT_TRACK).toBeUndefined();
    expect(disabledByPolicyEnv.OTEL_SDK_DISABLED).toBeUndefined();

    writePrivacyState({ policy: { childTelemetryOptOut: true } }, baseDir);
    const disabledByEnvOverride = sanitizeAgentChildEnv({
      PATH: "/usr/bin",
      N8GNULL_CHILD_TELEMETRY_OPTOUT: "0",
    });
    expect(disabledByEnvOverride.DO_NOT_TRACK).toBeUndefined();
  });
});
