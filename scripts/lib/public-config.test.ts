// @effect-diagnostics nodeBuiltinImport:off - Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env"), "N8GNULL_CLERK_CLI_OAUTH_CLIENT_ID=root\n");
    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).VITE_CLERK_CLI_OAUTH_CLIENT_ID).toBe("root");
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env.local"), "VITE_CLERK_CLI_OAUTH_CLIENT_ID=local\n");
    expect(loadRepoEnv({ baseEnv: {}, repoRoot }).N8GNULL_CLERK_CLI_OAUTH_CLIENT_ID).toBe("local");
    expect(
      loadRepoEnv({ baseEnv: { N8GNULL_CLERK_CLI_OAUTH_CLIENT_ID: "ci" }, repoRoot }),
    ).toMatchObject({
      N8GNULL_CLERK_CLI_OAUTH_CLIENT_ID: "ci",
      VITE_CLERK_CLI_OAUTH_CLIENT_ID: "ci",
    });
  });

  it("does not copy server settings into public build variables", () => {
    const baseEnv = {
      N8GNULL_CLERK_PUBLISHABLE_KEY: "sample",
      N8GNULL_CLERK_JWT_TEMPLATE: "example",
      N8GNULL_RELAY_URL: "https://relay.example.test",
      N8GNULL_RELAY_CLIENT_OTLP_TRACES_TOKEN: "fixture",
      N8GNULL_MOBILE_OTLP_TRACES_TOKEN: "fixture",
    };
    expect(loadRepoEnv({ baseEnv, repoRoot: makeTemporaryDirectory() })).toEqual(baseEnv);
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}
