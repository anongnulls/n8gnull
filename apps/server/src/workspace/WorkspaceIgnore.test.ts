import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { IgnoreBudget, parseIgnoreFile } from "./IgnorePatterns.ts";
import {
  decideByIgnoreFiles,
  readWorkspaceIgnore,
  workspaceIgnoreUnchanged,
} from "./WorkspaceIgnore.ts";

const allowed = () => true;
const tempRules = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const file = path.join(root, ".ignore");
  return {
    fs,
    file,
    other: path.join(root, "other"),
    read: Effect.promise(() => readWorkspaceIgnore(file, allowed)),
    unchanged: (previous: string | undefined) =>
      Effect.promise(() => workspaceIgnoreUnchanged(file, previous, allowed)),
  };
});

it.effect("observes absence, rule edits of the same size, removal and policy exclusions", () =>
  Effect.gen(function* () {
    const { fs, file, read, unchanged } = yield* tempRules;
    expect(yield* read).toBeUndefined();
    expect(yield* unchanged(undefined)).toBe(true);
    yield* fs.writeFileString(file, "private");
    const rules = yield* read;
    expect(rules?.decide("private", false)).toBe("ignored");
    expect(yield* unchanged(undefined)).toBe(false);
    expect(yield* unchanged(rules?.fingerprint)).toBe(true);
    expect(yield* Effect.promise(() => readWorkspaceIgnore(file, () => false))).toBeUndefined();
    yield* fs.writeFileString(file, "another");
    expect(yield* unchanged(rules?.fingerprint)).toBe(false);
    yield* fs.remove(file);
    expect(yield* unchanged(rules?.fingerprint)).toBe(false);
    expect(yield* unchanged(undefined)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "accepts exactly 64 KiB and withholds everything when the file grows beyond the cap",
  () =>
    Effect.gen(function* () {
      const { fs, file, read, unchanged } = yield* tempRules;
      const exact = "!public\n#".padEnd(64 * 1024, "x");
      yield* fs.writeFileString(file, exact);
      const rules = yield* read;
      expect(rules?.decide("public", false)).toBe("included");
      yield* fs.writeFileString(file, exact + "x");
      const oversized = yield* read;
      expect(oversized?.unavailable).toBe(true);
      expect(oversized?.decide("public", false)).toBe("ignored");
      expect(yield* unchanged(rules?.fingerprint)).toBe(false);
      expect(yield* unchanged(oversized?.fingerprint)).toBe(true);
      yield* fs.writeFileString(file, "!public");
      expect(yield* unchanged(oversized?.fingerprint)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("withholds a multiply linked rule file and recovers when its extra link is removed", () =>
  Effect.gen(function* () {
    const { fs, file, other, read, unchanged } = yield* tempRules;
    yield* fs.writeFileString(other, "!public");
    yield* fs.link(other, file);
    const blocked = yield* read;
    expect(blocked?.unavailable).toBe(true);
    expect(blocked?.decide("public", false)).toBe("ignored");
    yield* fs.remove(other);
    expect(yield* unchanged(blocked?.fingerprint)).toBe(false);
    expect((yield* read)?.decide("public", false)).toBe("included");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses symlink rules even if their targets are readable",
  () =>
    Effect.gen(function* () {
      const { fs, file, other, read, unchanged } = yield* tempRules;
      yield* fs.writeFileString(other, "!public");
      yield* fs.symlink(other, file);
      expect((yield* read)?.unavailable).toBe(true);
      expect((yield* read)?.decide("public", false)).toBe("ignored");
      expect(yield* unchanged(undefined)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("uses the nearest matching directory, including boundaries, and shares the evaluation budget", () => {
  const rules = [
    { directory: "src", file: parseIgnoreFile("!/keep.txt") },
    { directory: "", file: parseIgnoreFile("*.txt") },
  ];
  expect(decideByIgnoreFiles("src/keep.txt", false, rules)).toBe("included");
  expect(decideByIgnoreFiles("src/deep/keep.txt", false, rules)).toBe("ignored");
  expect(decideByIgnoreFiles("src2/keep.txt", false, rules)).toBe("ignored");
  const budget = new IgnoreBudget();
  budget.spend(Number.MAX_SAFE_INTEGER);
  expect(decideByIgnoreFiles("src/keep.txt", false, rules, budget)).toBe("ignored");
});
