// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO, and reads spy on native realpath.
import * as NodeFSP from "node:fs/promises";

import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import { ProjectWriteFileResult, T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import { withWindowsWriteParent } from "./windowsWrite.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    open: vi.fn(actual.open),
    writeFile: vi.fn(actual.writeFile),
  };
});

const encodeWriteResult = Schema.encodeEffect(ProjectWriteFileResult);

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  contains: (cwd) => Effect.succeed(!cwd.includes(UNKNOWN_WORKSPACE_PREFIX)),
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(
    WorkspaceEntries.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(layerKnownWorkspacesTest),
    ),
  ),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(
    WorkspaceEntries.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(layerKnownWorkspacesTest),
    ),
  ),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it("keeps unrelated workspace operations available without the Windows save guard", async () => {
  const native = process.getBuiltinModule;
  const getBuiltin = vi
    .spyOn(process, "getBuiltinModule")
    .mockImplementation(((id: string) =>
      id === "node:ffi" ? undefined : native(id)) as typeof process.getBuiltinModule);
  try {
    await expect(
      Layer.build(layerTest).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.scoped,
        Effect.runPromise,
      ),
    ).resolves.toBeDefined();
  } finally {
    getBuiltin.mockRestore();
  }
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  it.effect("rejects direct reads of unregistered targets", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* makeTempDir;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: UNKNOWN_WORKSPACE_PREFIX });
      yield* writeTextFile(outside, "unregistered.txt", "unregistered");
      const relativePath = path.join(outside, "unregistered.txt");
      expect(yield* service.readFile({ cwd, relativePath }).pipe(Effect.flip)).toBeInstanceOf(
        WorkspacePaths.WorkspacePathOutsideRootError,
      );
      expect((yield* service.getMetadata({ paths: [relativePath] })).entries).toEqual([null]);
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "refuses swapped leaves and parents before reading bytes",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const open = vi.mocked(NodeFSP.open);
        const original = open.getMockImplementation()!;
        yield* writeTextFile(config.secretsDir, "mutable.txt", "confidential");
        for (const swapParent of [false, true]) {
          const cwd = yield* makeTempDir;
          const relativePath = "docs/mutable.txt";
          yield* writeTextFile(cwd, relativePath, "permitted");
          expect((yield* service.readFile({ cwd, relativePath })).contents).toBe("permitted");
          let swapped = false;
          open.mockImplementation(async (name, ...args) => {
            if (!swapped && path.basename(String(name)) === "mutable.txt") {
              swapped = true;
              const target = path.join(cwd, swapParent ? "docs" : relativePath);
              await NodeFSP.rename(target, target + ".old");
              await NodeFSP.symlink(
                swapParent ? config.secretsDir : path.join(config.secretsDir, "mutable.txt"),
                target,
              );
            }
            return original(name, ...args);
          });
          try {
            const denied = yield* service.readFile({ cwd, relativePath }).pipe(Effect.flip);
            expect(denied).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
            expect(swapped).toBe(true);
          } finally {
            open.mockImplementation(original);
          }
        }
      }),
  );

  it.effect.skipIf(!symlinksSupported)("pins the parent for nested creation and overwrite", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const open = vi.mocked(NodeFSP.open);
      const write = vi.mocked(NodeFSP.writeFile);
      const originalOpen = open.getMockImplementation()!;
      const originalWrite = write.getMockImplementation()!;
      for (const create of [false, true]) {
        const relativePath = create ? "docs/nested/new.txt" : "docs/keep.txt";
        const control = yield* makeTempDir;
        yield* writeTextFile(control, "docs/keep.txt", "permitted");
        yield* service.writeFile({ cwd: control, relativePath, contents: "edited" });
        expect(yield* fs.readFileString(path.join(control, relativePath))).toBe("edited");

        const cwd = yield* makeTempDir;
        const outside = yield* makeTempDir;
        yield* writeTextFile(cwd, "docs/keep.txt", "permitted");
        yield* writeTextFile(outside, ".git/keep.txt", "protected");
        const parent = path.join(cwd, "docs");
        const destination = path.join(outside, ".git");
        let swapped = false;
        const swap = async (name: string) => {
          if (swapped || path.basename(name) !== (create ? "nested" : "keep.txt")) return;
          swapped = true;
          await NodeFSP.rename(parent, parent + ".old");
          await NodeFSP.symlink(destination, parent);
        };
        open.mockImplementation(async (name, ...args) => {
          await swap(String(name));
          return originalOpen(name, ...args);
        });
        write.mockImplementation(async (name, ...args) => {
          await swap(create ? path.dirname(String(name)) : String(name));
          return originalWrite(name, ...args);
        });
        try {
          const result = yield* service
            .writeFile({ cwd, relativePath, contents: "edited" })
            .pipe(Effect.exit);
          expect(result._tag).toBe("Failure");
          expect(swapped).toBe(true);
          expect(yield* fs.readDirectory(destination)).toEqual(["keep.txt"]);
          expect(yield* fs.readFileString(path.join(destination, "keep.txt"))).toBe("protected");
        } finally {
          open.mockImplementation(originalOpen);
          write.mockImplementation(originalWrite);
        }
      }
    }),
  );

  for (const move of [
    "parent",
    "new file parent",
    "parent at close",
    "parent at directory close",
    "file",
    "linked parent",
  ]) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `reports a committed save when the destination moves during a write (${move})`,
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* fs.realPath(yield* makeTempDir);
          const relativePath = "docs/changed.txt";
          const parent = path.join(cwd, "docs");
          const target = path.join(cwd, relativePath);
          if (move === "linked parent") {
            yield* fs.makeDirectory(path.join(cwd, "actual"));
            yield* fs.symlink(path.join(cwd, "actual"), parent);
          }
          if (move !== "new file parent") yield* writeTextFile(cwd, relativePath, "old");
          const swap = async () => {
            if (move === "file") {
              await NodeFSP.rename(target, target + ".old");
            } else {
              await NodeFSP.rename(parent, parent + ".old");
              await NodeFSP.mkdir(parent);
            }
            await NodeFSP.writeFile(target, "replacement");
          };
          const open = vi.mocked(NodeFSP.open);
          const original = open.getMockImplementation()!;
          open.mockImplementation(async (name, ...args) => {
            const handle = await original(name, ...args);
            // Linux addresses the leaf through the pinned directory in procfs.
            const intercept = move === "parent at directory close" ? "docs" : "changed.txt";
            if (path.basename(String(name)) !== intercept) return handle;
            if (move === "parent at close" || move === "parent at directory close") {
              const close = handle.close.bind(handle);
              handle.close = async () => {
                await close();
                await swap();
              };
            } else {
              const truncate = handle.truncate.bind(handle);
              handle.truncate = async (size) => {
                await truncate(size);
                await swap();
              };
            }
            return handle;
          });
          try {
            const result = yield* service.writeFile({ cwd, relativePath, contents: "saved" });
            const moved =
              move === "file" ? target + ".old" : path.join(parent + ".old", "changed.txt");
            expect(yield* fs.readFileString(moved)).toBe("saved");
            expect(yield* fs.readFileString(target)).toBe("replacement");
            expect(yield* encodeWriteResult(result)).toEqual({
              relativePath,
              pathChanged: true,
            });
          } finally {
            open.mockImplementation(original);
          }
        }),
    );
  }

  for (const change of [
    "file close",
    "directory close",
    "write failure",
    "chmod",
    "before saved stat",
    "after comparison",
    "external edit",
    "restored mtime",
    "replacement",
    "alias",
  ]) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `distinguishes committed file contents from a confirmed path (${change})`,
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const cwd = yield* fs.realPath(yield* makeTempDir);
          const target = path.join(cwd, "docs", "status.txt");
          const alias = path.join(cwd, "link.txt");
          const relativePath = change === "alias" ? "link.txt" : "docs/status.txt";
          yield* writeTextFile(cwd, "docs/status.txt", "old");
          if (change === "alias") {
            yield* writeTextFile(cwd, "replacement.txt", "other");
            yield* fs.symlink(target, alias);
          }
          yield* Effect.promise(() => NodeFSP.chmod(target, 0o600));
          const open = vi.mocked(NodeFSP.open);
          const original = open.getMockImplementation()!;
          const realpath = vi.mocked(NodeFSP.realpath);
          const resolve = realpath.getMockImplementation()!;
          const fixedTime = 1_735_689_600;
          let writes = 0;
          let changed = false;
          realpath.mockImplementation(async (name, ...args) => {
            const result = await resolve(name, ...args);
            if (change === "alias" && String(name) === alias && writes && !changed) {
              await NodeFSP.unlink(alias);
              await NodeFSP.symlink(path.join(cwd, "replacement.txt"), alias);
              changed = true;
            }
            return result;
          });
          open.mockImplementation(async (name, ...args) => {
            const handle = await original(name, ...args);
            const basename = path.basename(String(name));
            const close = handle.close.bind(handle);
            if (basename === "status.txt" && writes === 0) {
              const write = handle.writeFile.bind(handle);
              handle.writeFile = async (...data) => {
                if (change === "write failure") throw new Error("Write failed");
                await write(...data);
                if (change === "before saved stat") await NodeFSP.writeFile(target, "other");
                if (change === "restored mtime" || change === "after comparison")
                  await handle.utimes(fixedTime, fixedTime);
                writes++;
              };
              handle.close = async () => {
                await close();
                if (change === "file close") throw new Error("File close failed");
                if (change === "chmod" || change === "after comparison")
                  await NodeFSP.chmod(target, 0o644);
                if (change === "external edit") await NodeFSP.writeFile(target, "other");
                if (change === "restored mtime" && !changed) {
                  changed = true;
                  await NodeFSP.writeFile(target, "other");
                  await NodeFSP.utimes(target, fixedTime, fixedTime);
                }
                if (change === "replacement") {
                  await NodeFSP.unlink(target);
                  await NodeFSP.writeFile(target, "saved");
                }
              };
            } else if (basename === "status.txt" && change === "after comparison") {
              handle.close = async () => {
                await close();
                await NodeFSP.writeFile(target, "other");
                await NodeFSP.utimes(target, fixedTime, fixedTime);
              };
            } else if (basename === "docs" && change === "directory close") {
              handle.close = async () => {
                await close();
                if (writes) throw new Error("Directory close failed");
              };
            }
            return handle;
          });
          try {
            const save = service.writeFile({ cwd, relativePath, contents: "saved" });
            if (change === "write failure") {
              expect(yield* save.pipe(Effect.flip)).toMatchObject({ operation: "write-file" });
              expect(writes).toBe(0);
              return;
            }
            const outcome = yield* save.pipe(Effect.exit);
            if (outcome._tag === "Failure") throw new Error("Save was rejected");
            const result = outcome.value;
            expect(writes).toBe(1);
            expect(yield* fs.readFileString(target)).toBe(
              ["before saved stat", "after comparison", "external edit", "restored mtime"].includes(
                change,
              )
                ? "other"
                : "saved",
            );
            if (change === "alias") expect(yield* fs.readFileString(alias)).toBe("other");
            if (change === "chmod") {
              expect(result).toEqual({ relativePath });
            } else {
              expect(result).toEqual({ relativePath, pathChanged: true });
            }
          } finally {
            realpath.mockImplementation(resolve);
            open.mockImplementation(original);
          }
        }),
    );
  }

  it.effect.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "retains the saved inode until confirmation and releases it on interruption",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.realPath(yield* makeTempDir);
        const relativePath = "interrupted.txt";
        const file = path.join(cwd, relativePath);
        const started = yield* Deferred.make<void>();
        const pins = Effect.promise(async () => {
          const fds = await NodeFSP.readdir("/proc/self/fd");
          const names = await Promise.all(
            fds.map((fd) => NodeFSP.readlink("/proc/self/fd/" + fd).catch(() => "")),
          );
          return names.filter((name) => name === file).length;
        });
        const refresh = vi
          .spyOn(entries, "refresh")
          .mockImplementation(() =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          );
        try {
          const writing = yield* Effect.forkChild(
            service.writeFile({ cwd, relativePath, contents: "saved" }),
          );
          yield* Deferred.await(started);
          expect(yield* pins).toBe(1);
          yield* Fiber.interrupt(writing);
          expect(yield* pins).toBe(0);
          expect(yield* fs.readFileString(file)).toBe("saved");
        } finally {
          refresh.mockRestore();
        }
      }),
  );

  for (const phase of ["writer", "parent"]) {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      `refreshes committed creations despite a close failure (${phase})`,
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const entries = yield* WorkspaceEntries.WorkspaceEntries;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* fs.realPath(yield* makeTempDir);
          const relativePath = "notes/new.txt";
          const refresh = vi.spyOn(entries, "refresh").mockReturnValue(Effect.void);
          const open = vi.mocked(NodeFSP.open);
          const original = open.getMockImplementation()!;
          let written = false;
          open.mockImplementation(async (name, ...args) => {
            const handle = await original(name, ...args);
            const basename = path.basename(String(name));
            if (basename === "new.txt") written = true;
            if (basename === (phase === "writer" ? "new.txt" : "notes")) {
              const close = handle.close.bind(handle);
              handle.close = async () => {
                await close();
                if (written) throw new Error("Close failed");
              };
            }
            return handle;
          });
          try {
            for (const contents of ["created", "overwritten"]) {
              written = false;
              const result = yield* service.writeFile({ cwd, relativePath, contents });
              expect(result).toEqual({ relativePath, pathChanged: true });
              expect(yield* fs.readFileString(path.join(cwd, relativePath))).toBe(contents);
              expect(refresh).toHaveBeenCalledOnce();
            }
          } finally {
            open.mockImplementation(original);
            refresh.mockRestore();
          }
        }),
    );
  }

  it.effect("explains hard-linked read refusals even when missing files are allowed", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* makeTempDir;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: UNKNOWN_WORKSPACE_PREFIX });
      const relativePath = "notes.txt";
      const file = path.join(cwd, relativePath);
      yield* writeTextFile(cwd, relativePath, "ordinary");
      for (const root of [cwd, outside]) {
        const secondName = path.join(root, "other.txt");
        yield* Effect.promise(() => NodeFSP.link(file, secondName));
        const error = yield* service
          .readFile({ cwd, relativePath, allowMissing: true })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "WorkspaceHardLinkedFileError",
          operation: "open",
          message: expect.stringContaining("Cannot open a hard-linked file"),
        });
        expect(error.message).not.toContain(secondName);
        if (root === outside) {
          const denied = yield* service
            .readFile({ cwd, relativePath: secondName })
            .pipe(Effect.flip);
          expect(denied._tag).toBe("WorkspacePathOutsideRootError");
          expect(denied.message).not.toContain("hard-linked");
        }
        yield* fs.remove(secondName);
        expect((yield* service.readFile({ cwd, relativePath })).contents).toBe("ordinary");
      }
    }),
  );

  it.effect("rejects a hard-linked save with a specific explanation", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* makeTempDir;
      const relativePath = "original.txt";
      const file = path.join(cwd, relativePath);
      const other = path.join(cwd, "other.txt");
      yield* writeTextFile(cwd, relativePath, "unchanged");
      yield* Effect.promise(() => NodeFSP.link(file, other));
      const error = yield* service
        .writeFile({ cwd, relativePath, contents: "edited" })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "WorkspaceHardLinkedFileError",
        message: expect.stringContaining("hard-linked file"),
      });
      expect(yield* fs.readFileString(file)).toBe("unchanged");
      expect(yield* fs.readFileString(other)).toBe("unchanged");
    }),
  );

  it.effect("rechecks a newly created file after the workspace refresh", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const entries = yield* WorkspaceEntries.WorkspaceEntries;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.realPath(yield* makeTempDir);
      const relativePath = "docs/new.txt";
      const target = path.join(cwd, relativePath);
      const refresh = vi.spyOn(entries, "refresh").mockImplementation(() =>
        Effect.promise(async () => {
          await NodeFSP.rename(target, target + ".old");
          await NodeFSP.writeFile(target, "replacement");
        }),
      );
      try {
        const result = yield* service.writeFile({ cwd, relativePath, contents: "saved" });
        expect(refresh).toHaveBeenCalledOnce();
        expect(yield* fs.readFileString(target)).toBe("replacement");
        expect(yield* fs.readFileString(target + ".old")).toBe("saved");
        expect(yield* encodeWriteResult(result)).toEqual({ relativePath, pathChanged: true });
      } finally {
        refresh.mockRestore();
      }
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads, overwrites and creates files beneath a search-only ancestor",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const relativePath = "restricted/docs/example.txt";
        yield* writeTextFile(cwd, relativePath, "readable");
        const ancestor = path.join(cwd, "restricted");
        yield* Effect.promise(() => NodeFSP.chmod(ancestor, 0o111));
        try {
          expect((yield* service.readFile({ cwd, relativePath })).contents).toBe("readable");
          for (const name of [relativePath, "restricted/docs/new/file.txt"]) {
            expect(
              yield* service.writeFile({ cwd, relativePath: name, contents: "edited" }),
            ).toEqual({ relativePath: name });
            expect((yield* service.readFile({ cwd, relativePath: name })).contents).toBe("edited");
          }
        } finally {
          yield* Effect.promise(() => NodeFSP.chmod(ancestor, 0o700));
        }
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "overwrites a write-only file even when the BOM cannot be read",
    () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const relativePath = "private.txt";
        yield* writeTextFile(cwd, relativePath, "original");
        const target = path.join(cwd, relativePath);
        yield* Effect.promise(() => NodeFSP.chmod(target, 0o200));
        const result = yield* service
          .writeFile({ cwd, relativePath, contents: "updated" })
          .pipe(Effect.ensuring(Effect.promise(() => NodeFSP.chmod(target, 0o600))));
        if (process.getuid?.() !== 0) expect(result).toEqual({ relativePath, pathChanged: true });
        expect((yield* service.readFile({ cwd, relativePath })).contents).toBe("updated");
      }),
  );

  it.effect("creates nested directories and overwrites the same file preserving its BOM", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* makeTempDir;
      const relativePath = "new/nested/example.txt";
      expect(yield* service.writeFile({ cwd, relativePath, contents: "\uFEFFfirst" })).toEqual({
        relativePath,
      });
      expect(yield* service.writeFile({ cwd, relativePath, contents: "second" })).toEqual({
        relativePath,
      });
      expect(Buffer.from(yield* fs.readFile(path.join(cwd, relativePath))).toString("utf8")).toBe(
        "\uFEFFsecond",
      );
    }),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "pins Windows parents against rename and refuses junctions",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.realPath(yield* makeTempDir);
        const outside = yield* fs.realPath(yield* makeTempDir);
        const parent = path.join(cwd, "new", "nested");
        yield* Effect.promise(async () => {
          await withWindowsWriteParent(path.join(parent, "file.txt"), async (directory) => {
            expect(directory).toBe(parent);
            await expect(NodeFSP.rename(directory, directory + ".old")).rejects.toThrow();
          });
          await NodeFSP.rename(parent, parent + ".old");
          await NodeFSP.symlink(outside, parent, "junction");
          await expect(
            withWindowsWriteParent(path.join(parent, "child", "file.txt"), async () => undefined),
          ).rejects.toThrow("ordinary directory");
          expect(await NodeFSP.readdir(outside)).toEqual([]);
        });
      }),
  );

  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect.each(["~/.claude/CLAUDE.md"])(
      "reads %s from the server home outside the workspace",
      (relativePath) =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const home = yield* makeTempDir;
          yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
          yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

          const result = yield* workspaceFileSystem
            .readFile({ cwd, relativePath })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(result).toEqual({
            relativePath,
            contents: "# Notes\n",
            byteLength: 8,
            truncated: false,
          });
        }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePath.layerWin32)),
        );
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(Effect.exit);

        expect(realpath.mock.calls.map(([target]) => target)).toEqual([
          "\\\\?\\UNC\\nas.test\\share\\project\\a.md",
        ]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reads through symlinks that resolve outside the workspace root as read-only",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "specs/design.md", "outside\n");
          yield* writeTextFile(cwd, "inside.md", "inside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "_files"));

          const result = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/specs/design.md",
          });
          expect(result).toMatchObject({
            relativePath: "_files/specs/design.md",
            contents: "outside\n",
            readOnly: true,
          });

          const inside = yield* workspaceFileSystem.readFile({ cwd, relativePath: "inside.md" });
          expect(inside.readOnly).toBeUndefined();

          const missing = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: `_files/missing/${T3_PROJECT_FILE_NAME}`,
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);
        }),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name without leaking their contents", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
      }).pipe(
        Effect.provide(
          Layer.fresh(WorkspaceFileSystem.layer).pipe(
            Layer.provide(layerKnownWorkspacesTest),
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(
              Layer.mock(WorkspaceEntries.WorkspaceEntries)({
                refresh: () => Effect.die("An overwrite rescanned the workspace."),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );
  });
});
