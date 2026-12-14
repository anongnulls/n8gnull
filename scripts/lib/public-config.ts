// @effect-diagnostics nodeBuiltinImport:off - Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}): Record<string, string | undefined> {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  // Only the CLI sign-in client ID needs a public alias in the web build.
  const cliClientId = firstNonEmpty(
    [baseEnv, localEnv, rootEnv],
    "N8GNULL_CLERK_CLI_OAUTH_CLIENT_ID",
    "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  );
  return {
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
    ...(cliClientId
      ? {
          N8GNULL_CLERK_CLI_OAUTH_CLIENT_ID: cliClientId,
          VITE_CLERK_CLI_OAUTH_CLIENT_ID: cliClientId,
        }
      : {}),
  };
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
