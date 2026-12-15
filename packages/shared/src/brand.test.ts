import { assert, describe, it } from "@effect/vitest";
import {
  applyN8gnullEnvAdapter,
  buildBareHostAllowlistEnv,
  isAmbientAuthAllowed,
  sanitizeAgentChildEnv,
} from "./brand.ts";

describe("brand", () => {
  it("keeps explicit settings without creating or adopting legacy aliases", () => {
    const env: Record<string, string | undefined> = {
      T3CODE_HOME: "/ambient/legacy-home",
      T3CODE_PORT: "3773",
      T3CODE_WORKFLOWS: "/ambient/workflows",
      N3CODE_HOME: "/ambient/n3-home",
      N3_PORT: "9999",
      N8GNULL_HOME: "/explicit/n8gnull-home",
      N8GNULL_PORT: "4123",
      PATH: "/usr/bin",
    };

    applyN8gnullEnvAdapter(env);

    assert.deepEqual(env, {
      N8GNULL_HOME: "/explicit/n8gnull-home",
      N8GNULL_PORT: "4123",
      PATH: "/usr/bin",
    });
  });

  it("sanitizeAgentChildEnv strips host prefix vars and injects telemetry opt-out", () => {
    const cleaned = sanitizeAgentChildEnv(
      {
        PATH: "/usr/bin",
        N8GNULL_HOME: "/tmp/h",
        T3CODE_PORT: "3773",
        HTTP_PROXY: "http://127.0.0.1:8888",
      },
      { injectTelemetryOptOut: true },
    );

    assert.equal(cleaned.PATH, "/usr/bin");
    assert.isUndefined(cleaned.N8GNULL_HOME);
    assert.isUndefined(cleaned.T3CODE_PORT);
    assert.isUndefined(cleaned.HTTP_PROXY);
    assert.equal(cleaned.DO_NOT_TRACK, "1");
  });

  it("isAmbientAuthAllowed defaults to false and accepts truthy values case-insensitively", () => {
    assert.isFalse(isAmbientAuthAllowed({}));
    assert.isFalse(isAmbientAuthAllowed({ N8GNULL_ALLOW_AMBIENT_AUTH: "0" }));
    assert.isFalse(isAmbientAuthAllowed({ N8GNULL_ALLOW_AMBIENT_AUTH: "false" }));
    assert.isTrue(isAmbientAuthAllowed({ N8GNULL_ALLOW_AMBIENT_AUTH: "1" }));
    assert.isTrue(isAmbientAuthAllowed({ N8GNULL_ALLOW_AMBIENT_AUTH: "TRUE" }));
    assert.isTrue(isAmbientAuthAllowed({ N8GNULL_ALLOW_AMBIENT_AUTH: "Yes" }));
    assert.isTrue(isAmbientAuthAllowed({ N8GNULL_ALLOW_AMBIENT_AUTH: " on " }));
  });

  it("buildBareHostAllowlistEnv forwards only allowlisted vars and gates ambient auth + macOS USER", () => {
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
      TZ: "UTC",
      USER: "alice",
      LOGNAME: "alice",
      HOME: "/Users/alice",
      CARGO_HOME: "/Users/alice/.cargo",
      RUSTUP_HOME: "/Users/alice/.rustup",
      GOPATH: "/Users/alice/go",
      GIT_CONFIG_GLOBAL: "/Users/alice/.gitconfig",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      OPENAI_API_KEY: "sk-sentinel-openai",
      ANTHROPIC_API_KEY: "sk-sentinel-anthropic",
      AWS_ACCESS_KEY_ID: "AKIA-SENTINEL",
      HF_TOKEN: "hf_sentinel",
    };

    const bare = buildBareHostAllowlistEnv(hostEnv, {
      platform: "darwin",
      injectTelemetryOptOut: true,
    });
    assert.equal(bare.PATH, "/usr/bin:/bin");
    assert.equal(bare.LANG, "en_US.UTF-8");
    assert.equal(bare.LC_ALL, "en_US.UTF-8");
    assert.equal(bare.TERM, "xterm-256color");
    assert.equal(bare.TZ, "UTC");
    assert.equal(bare.DO_NOT_TRACK, "1");
    assert.isUndefined(bare.USER);
    assert.isUndefined(bare.LOGNAME);
    assert.isUndefined(bare.HOME);
    assert.isUndefined(bare.CARGO_HOME);
    assert.isUndefined(bare.RUSTUP_HOME);
    assert.isUndefined(bare.GOPATH);
    assert.isUndefined(bare.GIT_CONFIG_GLOBAL);
    assert.isUndefined(bare.SSH_AUTH_SOCK);
    assert.isUndefined(bare.OPENAI_API_KEY);
    assert.isUndefined(bare.ANTHROPIC_API_KEY);
    assert.isUndefined(bare.AWS_ACCESS_KEY_ID);
    assert.isUndefined(bare.HF_TOKEN);

    const darwinClaude = buildBareHostAllowlistEnv(hostEnv, {
      platform: "darwin",
      preserveMacOsUser: true,
      injectTelemetryOptOut: false,
    });
    assert.equal(darwinClaude.USER, "alice");
    assert.equal(darwinClaude.LOGNAME, "alice");

    const linuxPreserve = buildBareHostAllowlistEnv(hostEnv, {
      platform: "linux",
      preserveMacOsUser: true,
      injectTelemetryOptOut: false,
    });
    assert.isUndefined(linuxPreserve.USER);

    const ambientAllowed = buildBareHostAllowlistEnv(
      { ...hostEnv, N8GNULL_ALLOW_AMBIENT_AUTH: "1" },
      { platform: "darwin", injectTelemetryOptOut: false },
    );
    assert.equal(ambientAllowed.OPENAI_API_KEY, "sk-sentinel-openai");
    assert.equal(ambientAllowed.ANTHROPIC_API_KEY, "sk-sentinel-anthropic");
    assert.equal(ambientAllowed.AWS_ACCESS_KEY_ID, "AKIA-SENTINEL");
    assert.equal(ambientAllowed.HF_TOKEN, "hf_sentinel");
    assert.isUndefined(ambientAllowed.CARGO_HOME);
    assert.isUndefined(ambientAllowed.SSH_AUTH_SOCK);
  });
});
