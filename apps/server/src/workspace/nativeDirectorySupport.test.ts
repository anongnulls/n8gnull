import { afterEach, expect, it, vi } from "vite-plus/test";

import { assertDarwinDirectorySupport } from "./darwinDirectory.ts";
import { nativeDirectoryWarning } from "./nativeDirectorySupport.ts";
import { assertWindowsWriteSupport } from "./windowsWrite.ts";

afterEach(() => vi.restoreAllMocks());

function mockFfi(ffi: unknown) {
  const native = process.getBuiltinModule;
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
    id === "node:ffi" ? ffi : native(id)) as typeof process.getBuiltinModule);
}

it.each([
  ["darwin", "/usr/lib/libSystem.B.dylib", ["mkdirat", "openat", "close", "fgetattrlist"]],
  ["win32", "kernel32.dll", ["CreateFileW", "GetFileInformationByHandleEx", "CloseHandle"]],
] as const)(
  "checks the server's own %s bindings and releases the library",
  (platform, library, symbols) => {
    const close = vi.fn();
    const dlopen = vi.fn((_name: string, _signatures: object) => ({
      functions: {},
      lib: { close },
    }));
    mockFfi({ dlopen });
    expect(nativeDirectoryWarning(platform)).toBeNull();
    expect(dlopen).toHaveBeenCalledOnce();
    const [name, signatures] = dlopen.mock.calls[0]!;
    expect(name).toBe(library);
    expect(Object.keys(signatures)).toEqual(expect.arrayContaining([...symbols]));
    expect(close).toHaveBeenCalledOnce();
  },
);

it.each(["darwin", "win32"] as const)(
  "reports absent or denied %s FFI without disabling unrelated operations",
  (platform) => {
    const check = platform === "darwin" ? assertDarwinDirectorySupport : assertWindowsWriteSupport;
    for (const ffi of [
      undefined,
      {
        dlopen: () => {
          throw new Error("Permission denied");
        },
      },
    ]) {
      mockFfi(ffi);
      expect(nativeDirectoryWarning(platform)).toContain("node:ffi");
      expect(check).toThrow("node:ffi");
      vi.restoreAllMocks();
    }
  },
);

it("does not load native bindings on Linux", () => {
  const dlopen = vi.fn();
  mockFfi({ dlopen });
  expect(nativeDirectoryWarning("linux")).toBeNull();
  expect(dlopen).not.toHaveBeenCalled();
});
