import * as Schema from "effect/Schema";

/** Darwin cannot traverse /dev/fd/N. Bind the actual functions needed for
 * handle-relative directory creation and checkout verification, including
 * at startup, rather than assuming a particular Node build supports them. */
export const darwinDirectoryRequirement =
  "Creating directories and verifying nested clone folders on macOS require node:ffi and libSystem. Use the standard Node.js 26.15.0 build with FFI available.";

export class DarwinDirectoryBindingError extends Schema.TaggedError<DarwinDirectoryBindingError>()(
  "DarwinDirectoryBindingError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return darwinDirectoryRequirement;
  }
}

interface DarwinDirectoryBinding {
  readonly functions: {
    mkdirat: (fd: number, name: string, mode: number) => number;
    openat: (fd: number, name: string, flags: number) => number;
    close: (fd: number) => number;
    fgetattrlist: (
      fd: number,
      attributes: Buffer,
      data: Buffer,
      size: bigint,
      options: bigint,
    ) => number;
  };
  readonly lib: { close: () => void };
}

export function openDarwinDirectoryBinding(): DarwinDirectoryBinding {
  try {
    const ffi = process.getBuiltinModule("node:ffi") as
      | { dlopen: (lib: string, signatures: object) => DarwinDirectoryBinding }
      | undefined;
    if (!ffi) throw new Error("node:ffi unavailable");
    return ffi.dlopen("/usr/lib/libSystem.B.dylib", {
      mkdirat: { arguments: ["int32", "string", "uint16"], return: "int32" },
      openat: { arguments: ["int32", "string", "int32"], return: "int32" },
      close: { arguments: ["int32"], return: "int32" },
      fgetattrlist: {
        arguments: ["int32", "buffer", "buffer", "uint64", "uint64"],
        return: "int32",
      },
    });
  } catch (cause) {
    throw new DarwinDirectoryBindingError({ cause });
  }
}

export function assertDarwinDirectorySupport() {
  openDarwinDirectoryBinding().lib.close();
}
