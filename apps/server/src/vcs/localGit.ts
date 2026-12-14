import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as GitVcsDriver from "./GitVcsDriver.ts";

// Status can read objects in a partial clone. Keep missing objects local misses and
// constrain transports even if a remote changes after the URL check.
export const withLocalGit = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const env = yield* HostProcess.Environment;
  const allowed = env.GIT_ALLOW_PROTOCOL?.split(":");
  return yield* effect.pipe(
    Effect.provideService(HostProcess.Environment, {
      ...env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_ALLOW_PROTOCOL: !allowed || allowed.includes("file") ? "file" : "",
    }),
  );
});

export const isLocalGitRemote = Effect.fn("isLocalGitRemote")(function* (
  execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
  cwd: string,
  remote: string,
  prefix: readonly string[] = [],
) {
  // Git expands url.*.insteadOf before reporting the fetch URL.
  const resolved = yield* execute({
    operation: "GitVcsDriver.resolveLocalRemote",
    cwd,
    args: [...prefix, "remote", "get-url", "--", remote],
    allowNonZeroExit: true,
  });
  if (resolved.exitCode !== 0 || resolved.stdoutTruncated) return false;
  const url = resolved.stdout.replace(/\r?\n$/, "");
  if (!url || /[\r\n]/.test(url) || /^[\\/]{2}/.test(url)) return false;
  const drive = (yield* HostProcess.Platform) === "win32" && /^[A-Za-z]:[\\/]/.test(url);
  if (!drive && url.includes(":") && !/^file:\/\/\/[^/\\%]/.test(url)) return false;

  // A custom transport or upload command can contact another host even for a path.
  const helpers = yield* execute({
    operation: "GitVcsDriver.localTransportSettings",
    cwd,
    args: [
      ...prefix,
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^remote\\..*\\.(vcs|uploadpack)$",
    ],
    env: { GIT_CONFIG: undefined },
    allowNonZeroExit: true,
  });
  if (helpers.exitCode === 1 && helpers.stdout === "") return true;
  if (helpers.exitCode !== 0 || helpers.stdoutTruncated) return false;
  const keys = helpers.stdout.split("\0");
  return !keys.includes(`remote.${remote}.vcs`) && !keys.includes(`remote.${remote}.uploadpack`);
});
