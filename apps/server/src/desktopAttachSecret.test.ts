import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { desktopAttachSecretPath, writeDesktopAttachSecret } from "./desktopAttachSecret.ts";

describe("writeDesktopAttachSecret", () => {
  it.effect(
    "writes an owner-only 0600 regular file and replaces symlinks/permissive files atomically",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-attach-secret-" });
        const targetPath = desktopAttachSecretPath(path, stateDir);

        // 1. Pre-existing symlink must be replaced, never followed.
        const decoyPath = path.join(stateDir, "decoy-target");
        yield* fs.writeFileString(decoyPath, "untouched", { mode: 0o644 });
        // A restrictive umask can mask off the read bits on creation.
        if (platform !== "win32") {
          yield* fs.chmod(decoyPath, 0o644);
        }
        yield* fs.symlink(decoyPath, targetPath);

        yield* writeDesktopAttachSecret({
          stateDir,
          pid: 4242,
          desktopBootstrapSecret: "s".repeat(64),
        });

        assert.strictEqual(yield* fs.readFileString(decoyPath), "untouched");
        const targetInfo = yield* fs.lstat(targetPath);
        assert.strictEqual(targetInfo.type, "File");
        if (platform !== "win32") {
          assert.strictEqual(targetInfo.mode & 0o777, 0o600);
          const decoyInfo = yield* fs.lstat(decoyPath);
          assert.strictEqual(decoyInfo.mode & 0o777, 0o644);
        }
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(targetPath)), {
          pid: 4242,
          desktopBootstrapSecret: "s".repeat(64),
        });

        // 2. Pre-existing permissive 0644 regular file is atomically replaced with 0600.
        if (platform !== "win32") {
          yield* fs.chmod(targetPath, 0o644);
        }
        yield* writeDesktopAttachSecret({
          stateDir,
          pid: 5353,
          desktopBootstrapSecret: "t".repeat(64),
        });
        const updatedInfo = yield* fs.lstat(targetPath);
        assert.strictEqual(updatedInfo.type, "File");
        if (platform !== "win32") {
          assert.strictEqual(updatedInfo.mode & 0o777, 0o600);
        }
        assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(targetPath)), {
          pid: 5353,
          desktopBootstrapSecret: "t".repeat(64),
        });

        // 3. No leftover temp files.
        const entries = yield* fs.readDirectory(stateDir);
        assert.deepStrictEqual(
          entries.filter((entry) => entry.includes(".tmp")),
          [],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
