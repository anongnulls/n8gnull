import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { openVerifiedDirectory } from "../workspace/verifiedFiles.ts";
import { checkedCwdCommand } from "./checkedCwd.ts";

it.effect("checks the child cwd against the pinned directory before running a command", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux" && platform !== "darwin") return;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "checked-cwd-" }));
    const outer = path.join(root, "outer");
    const inner = path.join(outer, "inner");
    const cwd = path.join(inner, "checkout");
    yield* fs.makeDirectory(cwd, { recursive: true });
    const parents: string[] = [];
    const handle = yield* Effect.acquireRelease(
      Effect.promise(() =>
        openVerifiedDirectory(cwd, false, undefined, (identity) => parents.push(identity)),
      ),
      (handle) => Effect.promise(() => handle.close()),
    );
    const { dev, ino } = yield* Effect.promise(() => handle.stat({ bigint: true }));
    const run = (chain?: readonly string[]) => {
      const checked = checkedCwdCommand(platform, `${dev}:${ino}`, "/bin/pwd", [], chain);
      return spawner.exitCode(
        ChildProcess.make(checked.command, checked.args, {
          cwd,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      );
    };
    assert.equal(Number(yield* run(parents)), 0);
    const previous = path.join(root, "previous");
    yield* fs.rename(outer, previous);
    yield* fs.makeDirectory(outer);
    yield* fs.rename(path.join(previous, "inner"), inner);
    assert.equal(Number(yield* run()), 0);
    assert.equal(Number(yield* run(parents)), 125);
    yield* fs.rename(cwd, path.join(root, "original"));
    yield* fs.makeDirectory(cwd);
    assert.equal(Number(yield* run()), 125);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
