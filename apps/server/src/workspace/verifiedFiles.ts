// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { openDarwinDirectoryBinding } from "./darwinDirectory.ts";
import {
  openPinnedWindowsDirectory,
  isUnsupportedWindowsDirectory,
  withWindowsWriteParent,
  pinSavedWindowsFile,
} from "./windowsWrite.ts";

const platform = HostProcess.Platform.defaultValue();

// Darwin's O_NOFOLLOW_ANY rejects symlinks in every component. Linux instead
// opens each component relative to a pinned directory through procfs.
const noFollow = platform === "darwin" ? 0x20000000 : (NodeFS.constants.O_NOFOLLOW ?? 0);
const safeFlags = noFollow | (NodeFS.constants.O_NONBLOCK ?? 0);
// Linux O_PATH and Darwin O_SEARCH (O_EXEC | O_DIRECTORY) need only
// traversal permission. Listing directory entries still requires read access.
const directoryAccess = platform === "darwin" ? 0x40000000 : 1 << 21;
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
function makeDarwinDirectory(parent: NodeFSP.FileHandle, name: string) {
  const binding = openDarwinDirectoryBinding();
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
  onParent?: (identity: string) => void,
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
      if (onParent) {
        const { dev, ino } = await parent.stat({ bigint: true });
        onParent(`${dev}:${ino}`);
      }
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

// A leaf can keep its identity and public name while a higher directory
// moves. Walk back to the root, comparing every component of the original
// no-follow traversal before the caller publishes its reservation.
export async function namedCloneChainMatches(
  canonicalPath: string,
  identity: string,
  parents: readonly string[],
  signal: AbortSignal,
) {
  checkCanonical(canonicalPath);
  // Windows holds the entire chain against moves through the last check.
  if (platform === "win32") return true;
  let current = canonicalPath;
  for (let i = parents.length; i >= 0; i--) {
    signal.throwIfAborted();
    const stat = await NodeFSP.lstat(current, { bigint: true });
    const expected = i === parents.length ? identity : parents[i];
    if (!stat.isDirectory() || `${stat.dev}:${stat.ino}` !== expected) return false;
    const parent = NodePath.dirname(current);
    if (parent === current) return i === 0;
    current = parent;
  }
  return false;
}

// Darwin cannot traverse /dev/fd/N. Resolve the entire relative path
// without following aliases, starting from the original directory handle.
function matchesDarwinChild(parent: NodeFSP.FileHandle, relative: string, identity: string) {
  const binding = openDarwinDirectoryBinding();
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

// fgetattrlist returns a bounded record containing an attrreference_t
// relative to its own address. This checks the descriptor's current path
// without traversing a potentially replaced root.
function darwinPinHasName(fd: number, name: string) {
  const attributes = Buffer.alloc(24);
  attributes.writeUInt16LE(5, 0); // ATTR_BIT_MAP_COUNT
  attributes.writeUInt32LE(0x08000000, 4); // ATTR_CMN_FULLPATH
  const record = Buffer.alloc(4096);
  const binding = openDarwinDirectoryBinding();
  try {
    if (binding.functions.fgetattrlist(fd, attributes, record, BigInt(record.length), 0n) !== 0)
      return false;
    const size = record.readUInt32LE(0);
    const start = 4 + record.readInt32LE(4);
    const length = record.readUInt32LE(8);
    const end = start + length;
    return (
      start >= 12 &&
      length > 1 &&
      end <= size &&
      size <= record.length &&
      record[end - 1] === 0 &&
      record.subarray(start, end - 1).equals(Buffer.from(name))
    );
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
  selected: Awaited<ReturnType<typeof openPinnedDirectory>>,
) {
  const selectedIdentity = selected.identity;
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
  if (!("matchesChild" in checkout)) return platform === "win32";
  if (!(await checkout.matchesChild(relative, selectedIdentity))) return false;
  // A move of the entire checkout leaves the relative lookup valid. Confirm
  // both retained descriptors still have their intended public names.
  if (!checkout.hasName || !selected.hasName) return false;
  const names = await Promise.allSettled([
    checkout.hasName(checkoutPath),
    selected.hasName(selectedPath),
  ]);
  return names.every((result) => result.status === "fulfilled" && result.value);
}

/** Retain this pin until the last identity comparison. An open directory
 * prevents inode reuse even when libuv substitutes ctime for birthtime. */
export async function openPinnedDirectory(
  canonicalPath: string,
  create = false,
  signal?: AbortSignal,
  onParent?: (identity: string) => void,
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
  const handle = await openVerifiedDirectory(canonicalPath, create, signal, onParent);
  try {
    const { dev, ino } = await handle.stat({ bigint: true });
    const identity = `${dev}:${ino}`;
    return {
      // Linux launchers can enter this directory in a separate process. /proc/self
      // would address the launcher's descriptor table instead of the pin owner's.
      directory: platform === "linux" ? `/proc/${process.pid}/fd/${handle.fd}` : canonicalPath,
      identity,
      cwdIdentity: identity,
      hasName: async (name: string) =>
        platform === "darwin"
          ? darwinPinHasName(handle.fd, name)
          : (await NodeFSP.readlink(`/proc/self/fd/${handle.fd}`)) === name,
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
    if (platform === "darwin") await verifyName(canonicalPath, parent);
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
      if (stat.isFile() && stat.nlink > 1n)
        throw new WorkspaceHardLinkedFileError({ operation: "open" });
      if (stat.isFile() && stat.nlink !== 1n) throw new Error("Ambiguous file identity");
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  const directory = NodePath.dirname(canonicalPath);
  // O_NOFOLLOW_ANY checks the full path in the open itself.
  if (platform === "darwin") return open(directory);
  // Ownership transfers to the caller only after the parent closes successfully.
  let leaf: NodeFSP.FileHandle | undefined;
  try {
    return await withVerifiedDirectory(directory, async (pinned) => {
      leaf = await open(pinned);
      return leaf;
    });
  } catch (cause) {
    await leaf?.close();
    throw cause;
  }
}

/** Duplicate the open file before closing its writer. Keep its identity live
 * across directory cleanup and the optional index refresh, even after unlink. */
function retainSavedFile(handle: NodeFSP.FileHandle, canonicalPath: string) {
  if (platform === "win32") return pinSavedWindowsFile(canonicalPath);
  const fd =
    platform === "linux"
      ? NodeFS.openSync(`/proc/self/fd/${handle.fd}`, directoryAccess)
      : NodeFS.openSync(`/dev/fd/${handle.fd}`, NodeFS.constants.O_WRONLY);
  return () => NodeFS.closeSync(fd);
}

function sameVersion(a: NodeFS.BigIntStats, b: NodeFS.BigIntStats) {
  return (
    sameObject(a, b) &&
    b.nlink === 1n &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs
  );
}

// The first post-write stat may already reflect someone else's edit.
// Only a stable, byte-for-byte match can establish a confirmed version.
async function verifiedContents(name: string, saved: NodeFS.BigIntStats, contents: string) {
  const file = await openVerifiedFile(name);
  try {
    const stat = await file.stat({ bigint: true });
    if (!sameObject(saved, stat) || stat.nlink !== 1n || stat.size !== saved.size) return null;
    const expected = Buffer.from(contents);
    if (stat.size !== BigInt(expected.length)) return null;
    const buffer = Buffer.alloc(Math.min(expected.length, 64 * 1024));
    let offset = 0;
    while (offset < expected.length) {
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, expected.length - offset),
        offset,
      );
      if (
        !bytesRead ||
        !buffer.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))
      )
        return null;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    return sameVersion(stat, after) ? after : null;
  } finally {
    await file.close();
  }
}

export class WorkspaceHardLinkedFileError extends Schema.TaggedError<WorkspaceHardLinkedFileError>()(
  "WorkspaceHardLinkedFileError",
  { operation: Schema.Literals(["open", "write-file"]) },
) {
  override get message() {
    if (this.operation === "open")
      return "Cannot open a hard-linked file. Open a separate copy with a single link.";
    return "Cannot save a hard-linked file. Save a separate copy or remove the extra links first.";
  }
}

function requireWriteTarget(stat: NodeFS.BigIntStats) {
  if (!stat.isFile() || stat.nlink === 0n) throw new Error("Cannot replace this file");
  if (stat.nlink !== 1n) throw new WorkspaceHardLinkedFileError({ operation: "write-file" });
}

function saveDiagnostic(stage: string, cause: unknown) {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return {
    stage,
    code:
      typeof code === "string" && Object.hasOwn(NodeOS.constants.errno, code) ? code : "UNKNOWN",
  };
}

/** The caller must release the identity pin after the last destination check. */
export async function writeVerifiedText(
  canonicalPath: string,
  text: string,
  requestedPath = canonicalPath,
) {
  checkCanonical(canonicalPath);
  let committed = false;
  let created = false;
  let releasePin: (() => void) | undefined;
  const diagnostics: Array<ReturnType<typeof saveDiagnostic>> = [];
  let stage = "retain-file";
  const release = () => {
    try {
      releasePin?.();
    } catch (cause) {
      diagnostics.push(saveDiagnostic("release-file", cause));
    } finally {
      releasePin = undefined;
    }
  };
  const write = async (directory: string) => {
    const parent = await NodeFSP.stat(directory, { bigint: true });
    const target = NodePath.join(directory, NodePath.basename(canonicalPath));
    const before = await NodeFSP.lstat(target, { bigint: true }).catch(
      (cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
        return null;
      },
    );
    if (before) requireWriteTarget(before);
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
      requireWriteTarget(stat);
      let contents = text;
      if (checkBom) {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(3), 0, 3, 0);
        if (bytesRead === 3 && buffer.toString("utf8") === "\uFEFF") contents = "\uFEFF" + text;
      }
      await handle.truncate(0);
      await handle.writeFile(contents);
      committed = true;
      created = before === null;
      releasePin = retainSavedFile(handle, canonicalPath);
      // The Windows reference was opened by name under a locked parent.
      // Compare it to the still-open writer before either can be replaced.
      const saved =
        platform === "win32"
          ? await verifyName(canonicalPath, handle)
          : await handle.stat({ bigint: true });
      stage = "release-directory";
      return { parent, saved, contents };
    } finally {
      // Preserve the original failure when the write itself failed.
      await handle.close().catch((cause) => {
        if (committed) diagnostics.push(saveDiagnostic("close-writer", cause));
      });
    }
  };

  const directory = NodePath.dirname(canonicalPath);
  const result = await (
    platform === "win32"
      ? withWindowsWriteParent(canonicalPath, write)
      : withVerifiedDirectory(directory, write, true)
  ).catch((cause) => {
    // Cleanup cannot undo a completed write. Preserve the diagnostic without
    // turning the saved bytes into a retryable write failure.
    if (!committed) throw cause;
    diagnostics.push(saveDiagnostic(stage, cause));
    return null;
  });

  let confirmed: NodeFS.BigIntStats | null = null;
  const stillNamed = async () => {
    if (!result || !releasePin || diagnostics.length) return false;
    const { parent, saved } = result;
    if ((await NodeFSP.realpath(requestedPath)) !== canonicalPath) return false;
    if (!sameObject(parent, await NodeFSP.lstat(directory, { bigint: true }))) return false;
    const current = await NodeFSP.lstat(canonicalPath, { bigint: true });
    if (
      !current.isFile() ||
      current.nlink !== 1n ||
      !sameObject(saved, current) ||
      current.size !== saved.size
    )
      return false;
    if (!confirmed || !sameVersion(confirmed, current)) {
      confirmed = await verifiedContents(canonicalPath, saved, result.contents);
      if (
        !confirmed ||
        !sameVersion(confirmed, await NodeFSP.lstat(canonicalPath, { bigint: true }))
      )
        return false;
    }
    // A symlink can be retargeted while the physical destination is checked.
    return (await NodeFSP.realpath(requestedPath)) === canonicalPath;
  };
  const checkDestination = () =>
    stillNamed().catch((cause) => {
      diagnostics.push(saveDiagnostic("verify-destination", cause));
      return false;
    });
  return {
    created,
    pathChanged: !(await checkDestination()),
    checkDestination,
    diagnostics,
    release,
  };
}
