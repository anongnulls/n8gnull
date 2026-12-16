// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";

import { openPinnedDirectory } from "./verifiedFiles.ts";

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
