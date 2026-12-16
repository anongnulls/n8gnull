// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  openPinnedWindowsDirectory,
  isUnsupportedWindowsDirectory,
  withWindowsWriteParent,
} from "./windowsWrite.ts";

const platform = HostProcess.Platform.defaultValue();

// Darwin's O_NOFOLLOW_ANY rejects symlinks in every component. Linux instead
// opens each component relative to a pinned directory through procfs.
const noFollow = platform === "darwin" ? 0x20000000 : (NodeFS.constants.O_NOFOLLOW ?? 0);
const safeFlags = noFollow | (NodeFS.constants.O_NONBLOCK ?? 0);
// Linux O_PATH (not exposed by Node) only requires directory traversal
// permission. Reading entries through /proc/self/fd still requires read access.
const directoryAccess = platform === "linux" ? 1 << 21 : NodeFS.constants.O_RDONLY;
const directoryFlags = directoryAccess | NodeFS.constants.O_DIRECTORY | safeFlags;

function checkCanonical(name: string) {
  if (name.includes("\0") || NodePath.resolve(name) !== name) throw new Error("Noncanonical path");
}

function sameObject(a: NodeFS.BigIntStats, b: NodeFS.BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function verifyName(name: string, handle: NodeFSP.FileHandle, before?: NodeFS.BigIntStats) {
  const stat = await handle.stat({ bigint: true });
  if (
    (before && !sameObject(stat, before)) ||
    !sameObject(stat, await NodeFSP.lstat(name, { bigint: true })) ||
    (await NodeFSP.realpath(name)) !== name
  ) {
    throw new Error("File changed during access");
  }
  return stat;
}

// Node does not expose mkdirat, and /dev/fd on Darwin cannot traverse children.
// Keep this binding local to directory creation on that platform.
function makeDarwinDirectory(parent: NodeFSP.FileHandle, name: string) {
  const ffi = process.getBuiltinModule("node:ffi") as {
    dlopen: (
      lib: string,
      signatures: object,
    ) => {
      functions: { mkdirat: (fd: number, name: string, mode: number) => number };
      lib: { close: () => void };
    };
  };
  const binding = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
    mkdirat: { arguments: ["int32", "string", "uint16"], return: "int32" },
  });
  try {
    // A concurrent mkdir is fine. The following no-follow open is authoritative.
    binding.functions.mkdirat(parent.fd, name, 0o777);
  } finally {
    binding.lib.close();
  }
}

export async function openVerifiedDirectory(
  canonicalPath: string,
  create = false,
  signal?: AbortSignal,
): Promise<NodeFSP.FileHandle> {
  checkCanonical(canonicalPath);
  if (platform !== "linux" && platform !== "darwin") {
    throw new Error("Directory traversal unavailable");
  }
  let current = NodePath.parse(canonicalPath).root;
  let parent = await NodeFSP.open(current, directoryFlags);
  const pinned = () => (platform === "linux" ? `/proc/self/fd/${parent.fd}` : current);
  try {
    for (const component of canonicalPath
      .slice(current.length)
      .split(NodePath.sep)
      .filter(Boolean)) {
      const target = NodePath.join(pinned(), component);
      const next = await NodeFSP.open(target, directoryFlags).catch(
        async (error: NodeJS.ErrnoException) => {
          if (!create || error.code !== "ENOENT") throw error;
          await verifyName(current, parent);
          signal?.throwIfAborted();
          if (platform === "darwin") {
            makeDarwinDirectory(parent, component);
          } else {
            await NodeFSP.mkdir(target).catch((cause: NodeJS.ErrnoException) => {
              if (cause.code !== "EEXIST") throw cause;
            });
          }
          return NodeFSP.open(target, directoryFlags);
        },
      );
      const previous = parent;
      parent = next;
      current = NodePath.join(current, component);
      await previous.close();
    }
    await verifyName(canonicalPath, parent);
    return parent;
  } catch (error) {
    await parent.close();
    throw error;
  }
}

/** A missing or no-follow-rejected folder may be skipped. Operational
 * failures (including permission and descriptor limits) must propagate. */
export function isMissingOrDisallowedDirectory(cause: unknown): boolean {
  if (isUnsupportedWindowsDirectory(cause)) return true;
  if (!(cause instanceof Error) || !("code" in cause)) return false;
  return cause.code === "ENOENT" || cause.code === "ENOTDIR" || cause.code === "ELOOP";
}

// Do not use atime, which the directory listing itself may update.
function directoryRevision(stat: NodeFS.BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${stat.nlink}`;
}

/** Compare a public name to a pinned revision after temporary handles close.
 * The revision includes the device and inode as well as both change clocks. */
export async function namedDirectoryRevision(canonicalPath: string) {
  checkCanonical(canonicalPath);
  if ((await NodeFSP.realpath(canonicalPath)) !== canonicalPath)
    throw new Error("Directory changed");
  const stat = await NodeFSP.lstat(canonicalPath, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Directory changed");
  return directoryRevision(stat);
}

/** The caller retains the original directory pin. POSIX pins prevent inode
 * reuse but not renames, so the final operation must inspect the public name. */
export async function namedDirectoryMatches(canonicalPath: string, identity: string) {
  checkCanonical(canonicalPath);
  if (platform === "win32") {
    // The original Windows handle locks the entire path against renames.
    const pin = await openPinnedWindowsDirectory(canonicalPath, false);
    await pin.close();
    return pin.identity === identity;
  }
  if ((await NodeFSP.realpath(canonicalPath)) !== canonicalPath) return false;
  const stat = await NodeFSP.lstat(canonicalPath, { bigint: true });
  return stat.isDirectory() && `${stat.dev}:${stat.ino}` === identity;
}

// Darwin cannot traverse /dev/fd/N. Resolve the entire relative path
// without following aliases, starting from the original directory handle.
function matchesDarwinChild(parent: NodeFSP.FileHandle, relative: string, identity: string) {
  const ffi = process.getBuiltinModule("node:ffi") as {
    dlopen: (
      lib: string,
      signatures: object,
    ) => {
      functions: {
        openat: (fd: number, name: string, flags: number) => number;
        close: (fd: number) => number;
      };
      lib: { close: () => void };
    };
  };
  const binding = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
    openat: { arguments: ["int32", "string", "int32"], return: "int32" },
    close: { arguments: ["int32"], return: "int32" },
  });
  try {
    const fd = binding.functions.openat(parent.fd, relative, directoryFlags);
    if (fd < 0) return false;
    try {
      const stat = NodeFS.fstatSync(fd, { bigint: true });
      return stat.isDirectory() && `${stat.dev}:${stat.ino}` === identity;
    } finally {
      binding.functions.close(fd);
    }
  } finally {
    binding.lib.close();
  }
}

/** A child may retain its identity even when moved under a new checkout.
 * The caller pins both folders through validation and the project commit. */
export async function namedCheckoutMatches(
  checkout: Awaited<ReturnType<typeof openPinnedDirectory>>,
  checkoutPath: string,
  selectedPath: string,
  selectedIdentity: string,
) {
  checkCanonical(checkoutPath);
  checkCanonical(selectedPath);
  const relative = NodePath.relative(checkoutPath, selectedPath);
  if (!relative || NodePath.isAbsolute(relative) || relative.split(NodePath.sep).includes(".."))
    return false;
  // Windows locks the full chain of both names. POSIX requires an explicit
  // lookup relative to the retained checkout, not just two pathname stats.
  if ("matchesChild" in checkout && !(await checkout.matchesChild(relative, selectedIdentity)))
    return false;
  if (!(await namedDirectoryMatches(checkoutPath, checkout.identity))) return false;
  if (!(await namedDirectoryMatches(selectedPath, selectedIdentity))) return false;
  return !("matchesChild" in checkout) || checkout.matchesChild(relative, selectedIdentity);
}

/** Retain this pin until the last identity comparison. An open directory
 * prevents inode reuse even when libuv substitutes ctime for birthtime. */
export async function openPinnedDirectory(
  canonicalPath: string,
  create = false,
  signal?: AbortSignal,
) {
  checkCanonical(canonicalPath);
  if (platform === "win32") {
    const pin = await openPinnedWindowsDirectory(canonicalPath, create, signal);
    // The Windows pin prevents renames of the entire directory chain.
    return {
      ...pin,
      revision: async () => directoryRevision(await NodeFSP.stat(pin.directory, { bigint: true })),
    };
  }
  const handle = await openVerifiedDirectory(canonicalPath, create, signal);
  try {
    const { dev, ino } = await handle.stat({ bigint: true });
    const identity = `${dev}:${ino}`;
    return {
      // Linux launchers can enter this directory in a separate process. /proc/self
      // would address the launcher's descriptor table instead of the pin owner's.
      directory: platform === "linux" ? `/proc/${process.pid}/fd/${handle.fd}` : canonicalPath,
      identity,
      cwdIdentity: identity,
      matchesChild: async (relative: string, childIdentity: string) => {
        if (platform === "darwin") return matchesDarwinChild(handle, relative, childIdentity);
        const child = NodePath.join(`/proc/self/fd/${handle.fd}`, relative);
        if ((await NodeFSP.realpath(child)) !== NodePath.join(canonicalPath, relative))
          return false;
        const stat = await NodeFSP.lstat(child, { bigint: true });
        return stat.isDirectory() && `${stat.dev}:${stat.ino}` === childIdentity;
      },
      revision: async () => directoryRevision(await handle.stat({ bigint: true })),
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function withVerifiedDirectory<T>(
  canonicalPath: string,
  callback: (directory: string) => Promise<T>,
  create = false,
  onParentChanged?: (result: T, cause: unknown) => T,
): Promise<T> {
  if (platform !== "linux" && platform !== "darwin") {
    if (create || (await NodeFSP.realpath(canonicalPath)) !== canonicalPath) {
      throw new Error("Directory traversal unavailable");
    }
    return callback(canonicalPath);
  }
  const parent = await openVerifiedDirectory(canonicalPath, create);
  try {
    const result = await callback(
      platform === "linux" ? `/proc/self/fd/${parent.fd}` : canonicalPath,
    );
    if (platform === "darwin") {
      try {
        await verifyName(canonicalPath, parent);
      } catch (cause) {
        if (onParentChanged) return onParentChanged(result, cause);
        throw cause;
      }
    }
    return result;
  } finally {
    await parent.close();
  }
}

/** Open only the object at a previously authorized canonical name. The caller owns the handle. */
export async function openVerifiedFile(canonicalPath: string): Promise<NodeFSP.FileHandle> {
  checkCanonical(canonicalPath);
  const before = await NodeFSP.lstat(canonicalPath, { bigint: true });
  const open = async (directory: string) => {
    const handle = await NodeFSP.open(
      NodePath.join(directory, NodePath.basename(canonicalPath)),
      NodeFS.constants.O_RDONLY | safeFlags,
    );
    try {
      const stat = await verifyName(canonicalPath, handle, before);
      if (stat.isFile() && stat.nlink !== 1n) throw new Error("Ambiguous file identity");
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  const directory = NodePath.dirname(canonicalPath);
  // O_NOFOLLOW_ANY checks the full path in the open itself.
  return platform === "darwin" ? open(directory) : withVerifiedDirectory(directory, open);
}

/** Keep the parent pinned through creation and verify an existing inode before modifying it. */
export async function writeVerifiedText(
  canonicalPath: string,
  text: string,
  requestedPath = canonicalPath,
) {
  checkCanonical(canonicalPath);
  const write = async (directory: string) => {
    const parent = await NodeFSP.stat(directory, { bigint: true });
    const target = NodePath.join(directory, NodePath.basename(canonicalPath));
    const before = await NodeFSP.lstat(target, { bigint: true }).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
        return null;
      },
    );
    if (before && (!before.isFile() || before.nlink !== 1n)) {
      throw new Error("Cannot replace this file");
    }
    let checkBom = before !== null && !text.startsWith("\uFEFF");
    const flags = safeFlags | (before ? 0 : NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL);
    const handle = await NodeFSP.open(
      target,
      flags | (checkBom ? NodeFS.constants.O_RDWR : NodeFS.constants.O_WRONLY),
    ).catch((error: NodeJS.ErrnoException) => {
      if (!checkBom || (error.code !== "EACCES" && error.code !== "EPERM")) throw error;
      // A write-only file cannot be inspected for a BOM. Reuse the same
      // pinned parent and require the same inode before truncation below.
      checkBom = false;
      return NodeFSP.open(target, flags | NodeFS.constants.O_WRONLY);
    });
    try {
      const stat = await verifyName(canonicalPath, handle, before ?? undefined);
      if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Ambiguous write target");
      let contents = text;
      if (checkBom) {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(3), 0, 3, 0);
        if (bytesRead === 3 && buffer.toString("utf8") === "\uFEFF") contents = "\uFEFF" + text;
      }
      await handle.truncate(0);
      await handle.writeFile(contents);
      const saved = await handle.stat({ bigint: true }).catch(() => null);
      return { replacesFile: before !== null, pathChanged: false, parent, saved };
    } finally {
      await handle.close();
    }
  };
  const directory = NodePath.dirname(canonicalPath);
  const { replacesFile, pathChanged, parent, saved } =
    platform === "win32"
      ? await withWindowsWriteParent(canonicalPath, write)
      : await withVerifiedDirectory(directory, write, true, (result) => ({
          ...result,
          pathChanged: true,
        }));

  // A pin keeps the write on the authorized object, but the public name can
  // move even during close. Check both identities after releasing the handles.
  // Any failed check here must preserve the completed write and pause retries.
  const stillNamed = async () => {
    if (!saved || (await NodeFSP.realpath(requestedPath)) !== canonicalPath) return false;
    if (!sameObject(parent, await NodeFSP.lstat(directory, { bigint: true }))) return false;
    const current = await NodeFSP.lstat(canonicalPath, { bigint: true });
    return (
      current.isFile() &&
      current.nlink === 1n &&
      sameObject(saved, current) &&
      // POSIX may reuse an unlinked inode as soon as the handle closes.
      (platform === "win32" || saved.ctimeNs === current.ctimeNs)
    );
  };
  const checkDestination = () => stillNamed().catch(() => false);
  return {
    replacesFile,
    pathChanged: pathChanged || !(await checkDestination()),
    checkDestination,
  };
}
