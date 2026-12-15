import type { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import {
  resolveDefaultN8gnullBaseDir,
  canonicalClaudeConfigDirectory,
  resolveIsolatedProviderPaths,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";

export const resolveClaudeBaseDir = Effect.fn("resolveClaudeBaseDir")(function* () {
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isSome(config)) return config.value.baseDir;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  return resolveDefaultN8gnullBaseDir(home, environment);
});

export const defaultClaudeHome = Effect.fn("defaultClaudeHome")(function* (
  _path: Pick<Path.Path, "resolve" | "join">,
  instanceId?: ProviderInstanceId | string,
) {
  const baseDir = yield* resolveClaudeBaseDir();
  const id = instanceId?.trim() || "claudeAgent";
  const isDefault = id === "claudeAgent" || id === "claude";
  return resolveIsolatedProviderPaths(baseDir, "claudeAgent", id, isDefault).root;
});

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  instanceId?: ProviderInstanceId | string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, yield* HostProcess.HomeDirectory));
  }
  // An explicit instance variable is passed literally to the CLI, relative to its working directory.
  const instanceHome = environment?.CLAUDE_CONFIG_DIR?.trim();
  if (instanceHome) return cwd ? path.resolve(cwd, instanceHome) : path.resolve(instanceHome);
  return yield* defaultClaudeHome(path, instanceId);
});

export const withClaudeConfigDirectory = Effect.fn("withClaudeConfigDirectory")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  base: NodeJS.ProcessEnv,
  instanceId?: ProviderInstanceId | string,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const instance = !config.homePath.trim() && base.CLAUDE_CONFIG_DIR?.trim();
  const directory =
    instance || (yield* resolveClaudeHomePath(config, undefined, undefined, instanceId));
  return {
    ...base,
    CLAUDE_CONFIG_DIR: canonicalClaudeConfigDirectory(directory, yield* HostProcess.Platform),
  };
});
