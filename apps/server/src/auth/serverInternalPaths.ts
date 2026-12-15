// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

/** Compare canonical paths against a snapshot of the server's private roots. */
export const serverInternalPaths = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const resolve = (value: string) =>
    Effect.promise(() => NodeFSP.realpath(value).catch(() => path.resolve(value)));
  const [stateDir, secretsDir] = yield* Effect.all(
    [resolve(config.stateDir), resolve(config.secretsDir)],
    { concurrency: "unbounded" },
  );
  const isInternal = (file: string) =>
    isWithinRoot(path, file, secretsDir) ||
    (path.dirname(file) === stateDir && path.basename(file).toLowerCase().includes(".sqlite")) ||
    // macOS does not resolve /dev/fd/N to the open file's path.
    isWithinRoot(path, file, "/dev/fd");
  const needsFiltering = (root: string) =>
    [stateDir, secretsDir, "/dev/fd"].some((value) => isWithinRoot(path, value, root));
  return { isInternal, needsFiltering };
});

/** Builds a check for the server's own state files, which client file reads do not serve. */
export const makeIsServerInternalPath = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return Effect.fn("ServerInternalPaths.isServerInternalPath")(function* (filePath: string) {
    const policy = yield* serverInternalPaths.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(Path.Path, path),
    );
    const file = yield* Effect.promise(() =>
      NodeFSP.realpath(filePath).catch(() => path.resolve(filePath)),
    );
    return policy.isInternal(path.resolve(filePath)) || policy.isInternal(file);
  });
});
