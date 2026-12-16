// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it, vi } from "vite-plus/test";

import { openPinnedDirectory, openVerifiedFile } from "./verifiedFiles.ts";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFSP>()),
}));

it("stops a cancelled walk before creating the next missing component", async () => {
  const parent = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "clone-walk-")),
  );
  const first = NodePath.join(parent, "first");
  const target = NodePath.join(first, "second", "checkout");
  const cancellation = new AbortController();
  const resolveName = NodeFSP.realpath;
  const spy = vi.spyOn(NodeFSP, "realpath").mockImplementation(async (name) => {
    const actual = await resolveName(name);
    if (actual === first) cancellation.abort();
    return actual;
  });
  try {
    await expect(openPinnedDirectory(target, true, cancellation.signal)).rejects.toThrow();
    expect(cancellation.signal.aborted).toBe(true);
    expect(await NodeFSP.readdir(first)).toEqual([]);
  } finally {
    spy.mockRestore();
    await NodeFSP.rm(parent, { force: true, recursive: true });
  }
});

it("keeps a clone directory's identity through writes and distinguishes a replacement", async () => {
  const root = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "clone-pin-")),
  );
  const target = NodePath.join(root, "nested", "checkout");
  const windows = HostProcess.Platform.defaultValue() === "win32";
  try {
    await expect(openPinnedDirectory(target)).rejects.toThrow();
    expect(await NodeFSP.readdir(root)).toEqual([]);
    const pin = await openPinnedDirectory(target, true);
    try {
      if (!windows) {
        const { dev, ino } = await NodeFSP.stat(target, { bigint: true });
        // libuv can return mutable ctime for unavailable birthtime.
        expect(pin.identity).toBe(`${dev}:${ino}`);
      }
      await NodeFSP.mkdir(NodePath.join(pin.directory, ".git"));
      await NodeFSP.writeFile(NodePath.join(pin.directory, "README"), "test");
      const second = await openPinnedDirectory(target);
      try {
        expect(second.identity).toBe(pin.identity);
        expect(await NodeFSP.readdir(second.directory)).toContain("README");
      } finally {
        await second.close();
      }
      if (windows) {
        await expect(NodeFSP.rename(target, target + ".old")).rejects.toThrow();
        await pin.close();
      }
      await NodeFSP.rename(target, target + ".old");
      const replacement = await openPinnedDirectory(target, true);
      try {
        expect(replacement.identity).not.toBe(pin.identity);
      } finally {
        await replacement.close();
      }
    } finally {
      await pin.close();
    }
  } finally {
    await NodeFSP.rm(root, { force: true, recursive: true });
  }
});

it.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "closes the verified leaf if its parent fails to close",
  async () => {
    const parent = await NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "read-close-")),
    );
    const name = NodePath.join(parent, "example.txt");
    await NodeFSP.writeFile(name, "text");
    const open = NodeFSP.open;
    const leaves: NodeFSP.FileHandle[] = [];
    const spy = vi.spyOn(NodeFSP, "open").mockImplementation(async (target, ...args) => {
      const handle = await open(target, ...args);
      const basename = NodePath.basename(String(target));
      if (basename === "example.txt") leaves.push(handle);
      if (basename === NodePath.basename(parent)) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          throw new Error("Parent close failed");
        };
      }
      return handle;
    });
    try {
      await expect(openVerifiedFile(name)).rejects.toThrow("Parent close failed");
      expect(leaves).toHaveLength(1);
      expect(leaves[0]?.fd).toBe(-1);
    } finally {
      spy.mockRestore();
      await Promise.all(leaves.map((file) => file.close()));
      await NodeFSP.rm(parent, { recursive: true });
    }
  },
);
