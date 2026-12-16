// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

/** An unsupported path or reparse point, distinct from an I/O failure. */
class UnsupportedWindowsDirectoryError extends Schema.TaggedError<UnsupportedWindowsDirectoryError>()(
  "UnsupportedWindowsDirectoryError",
  { message: Schema.String },
) {}

export const isUnsupportedWindowsDirectory = Schema.is(UnsupportedWindowsDirectoryError);

const FILE_TRAVERSE = 0x20;
const FILE_READ_ATTRIBUTES = 0x80;
const FILE_SHARE_READ = 1;
const FILE_SHARE_WRITE = 2;
const FILE_WRITE_DATA = 2;
const OPEN_EXISTING = 3;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const FILE_ATTRIBUTE_TAG_INFO = 9;
const FILE_ID_INFO = 18;

interface KernelFunctions {
  CreateFileW: (
    path: Buffer,
    access: number,
    share: number,
    security: bigint,
    disposition: number,
    flags: number,
    template: bigint,
  ) => bigint;
  GetFileInformationByHandleEx: (
    handle: bigint,
    infoClass: number,
    buffer: Buffer,
    size: number,
  ) => number;
  CloseHandle: (handle: bigint) => number;
}

function bindKernel() {
  const ffi = process.getBuiltinModule("node:ffi") as
    | {
        dlopen: (
          name: string,
          definitions: object,
        ) => {
          functions: KernelFunctions;
          lib: { close: () => void };
        };
      }
    | undefined;
  if (!ffi) throw new Error("Windows saves require Node with node:ffi enabled");
  return ffi.dlopen("kernel32.dll", {
    CreateFileW: {
      arguments: ["buffer", "uint32", "uint32", "pointer", "uint32", "uint32", "pointer"],
      return: "pointer",
    },
    GetFileInformationByHandleEx: {
      arguments: ["pointer", "int32", "buffer", "uint32"],
      return: "int32",
    },
    CloseHandle: { arguments: ["pointer"], return: "int32" },
  });
}

/** Probe the actual binding at startup. Node versions, build options and permissions vary. */
export function assertWindowsWriteSupport() {
  try {
    bindKernel().lib.close();
  } catch (cause) {
    throw new Error(
      "Windows workspace saves require node:ffi and kernel32.dll. Start the server with the standard Node.js 26.15.0 build and enable FFI.",
      { cause },
    );
  }
}

function closeHandles(functions: KernelFunctions, handles: bigint[], lib: { close: () => void }) {
  const failures: unknown[] = [];
  for (const handle of handles.reverse()) {
    try {
      if (!functions.CloseHandle(handle)) failures.push(new Error("CloseHandle failed"));
    } catch (cause) {
      failures.push(cause);
    }
  }
  lib.close();
  if (failures.length) throw new AggregateError(failures, "Windows handle cleanup failed");
}

/** Hold the leaf against replacement while the write and directory handles close. */
export function pinSavedWindowsFile(target: string) {
  const { functions, lib } = bindKernel();
  const handles: bigint[] = [];
  const close = () => closeHandles(functions, handles, lib);
  try {
    const handle = functions.CreateFileW(
      Buffer.from(NodePath.win32.toNamespacedPath(target) + "\0", "utf16le"),
      FILE_WRITE_DATA | FILE_READ_ATTRIBUTES,
      FILE_SHARE_READ | FILE_SHARE_WRITE, // The original write handle is still open. Deny delete sharing.
      0n,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT,
      0n,
    );
    if (handle === 0n || BigInt.asIntN(64, handle) === -1n || handle === 0xffffffffn)
      throw new Error("Cannot pin the saved file");
    handles.push(handle);
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

// Keep every ancestor open without delete or write sharing. Open the reparse
// point itself and inspect its handle before using that directory as a parent.
function pin(directory: string, kernel: KernelFunctions, handles: bigint[]) {
  const name = NodePath.win32.toNamespacedPath(directory);
  const handle = kernel.CreateFileW(
    Buffer.from(name + "\0", "utf16le"),
    FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
    FILE_SHARE_READ,
    0n,
    OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
    0n,
  );
  if (handle === 0n || BigInt.asIntN(64, handle) === -1n || handle === 0xffffffffn) {
    throw new Error("Cannot pin the destination directory");
  }
  handles.push(handle);
  const info = Buffer.alloc(8);
  if (!kernel.GetFileInformationByHandleEx(handle, FILE_ATTRIBUTE_TAG_INFO, info, info.length)) {
    throw new Error("Cannot verify the destination directory");
  }
  const attrs = info.readUInt32LE();
  if (!(attrs & FILE_ATTRIBUTE_DIRECTORY) || attrs & FILE_ATTRIBUTE_REPARSE_POINT) {
    throw new UnsupportedWindowsDirectoryError({
      message: "Destination parent is not an ordinary directory",
    });
  }
  return handle;
}

/** Pin local drive paths only. Reject stream names, device names and Win32 aliases. */
async function openWindowsDirectory(
  target: string,
  { create, parentOnly }: { create: boolean; parentOnly: boolean },
  signal?: AbortSignal,
) {
  const root = NodePath.win32.parse(target).root;
  const components = target.slice(root.length).split("\\");
  if (
    !/^[a-z]:\\$/i.test(root) ||
    components.some(
      (part) =>
        !part ||
        /[\0:/]|[ .]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    )
  )
    throw new UnsupportedWindowsDirectoryError({ message: "Unsupported Windows destination" });

  const { functions, lib } = bindKernel();
  const handles: bigint[] = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    closeHandles(functions, handles, lib);
  };
  try {
    let directory = root;
    let leaf = pin(directory, functions, handles);
    for (const component of parentOnly ? components.slice(0, -1) : components) {
      directory = NodePath.win32.join(directory, component);
      try {
        await NodeFSP.lstat(directory);
      } catch (error) {
        if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        signal?.throwIfAborted();
        await NodeFSP.mkdir(directory).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code !== "EEXIST") throw cause;
        });
      }
      leaf = pin(directory, functions, handles);
      if ((await NodeFSP.realpath(directory)) !== directory) throw new Error("Directory changed");
    }
    return { directory, leaf, functions, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openPinnedWindowsDirectory(
  target: string,
  create: boolean,
  signal?: AbortSignal,
) {
  const { directory, leaf, functions, close } = await openWindowsDirectory(
    target,
    {
      create,
      parentOnly: false,
    },
    signal,
  );
  try {
    // FILE_ID_INFO holds the volume serial number and the full 128-bit file
    // ID. Keep the handle open across comparisons to prevent file ID reuse.
    const info = Buffer.alloc(24);
    if (
      !functions.GetFileInformationByHandleEx(leaf, FILE_ID_INFO, info, info.length) ||
      info.subarray(8).every((byte) => byte === 0)
    ) {
      throw new Error("Cannot identify the destination directory");
    }
    const identity = info.toString("hex");
    return { directory, identity, cwdIdentity: identity, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withWindowsWriteParent<T>(
  target: string,
  save: (parent: string) => Promise<T>,
): Promise<T> {
  const { directory, close } = await openWindowsDirectory(target, {
    create: true,
    parentOnly: true,
  });
  try {
    return await save(directory);
  } finally {
    await close();
  }
}
