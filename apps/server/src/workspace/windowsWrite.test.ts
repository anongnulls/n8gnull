// @effect-diagnostics nodeBuiltinImport:off
import { afterEach, expect, it, vi } from "vite-plus/test";

import { isMissingOrDisallowedDirectory } from "./verifiedFiles.ts";
import {
  assertWindowsWriteSupport,
  openPinnedWindowsDirectory,
  withWindowsWriteParent,
  pinSavedWindowsFile,
} from "./windowsWrite.ts";

const fs = vi.hoisted(() => ({ lstat: vi.fn(), mkdir: vi.fn(), realpath: vi.fn() }));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  ...fs,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function simulateWindows(reparse?: string) {
  const handles = new Map<bigint, string>();
  const functions = {
    CreateFileW: vi.fn((name: Buffer) => {
      const handle = BigInt(handles.size + 1);
      handles.set(handle, name.toString("utf16le").slice(4, -1));
      return handle;
    }),
    GetFileInformationByHandleEx: vi.fn((handle: bigint, type: number, output: Buffer) => {
      if (type === 18) {
        output.writeBigUInt64LE(123n);
        output.writeBigUInt64LE(456n, 16);
      } else {
        output.writeUInt32LE(handles.get(handle) === reparse ? 0x410 : 0x10);
      }
      return 1;
    }),
    CloseHandle: vi.fn((handle: bigint) => Number(handles.delete(handle))),
  };
  const close = vi.fn();
  const native = process.getBuiltinModule;
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
    id === "node:ffi"
      ? { dlopen: () => ({ functions, lib: { close } }) }
      : native(id)) as typeof process.getBuiltinModule);
  fs.mkdir.mockResolvedValue(undefined);
  fs.realpath.mockImplementation(async (name: string) => name);
  return { functions, handles, close };
}

it("probes and releases the Windows binding at startup without touching any paths", () => {
  const { close, functions } = simulateWindows();
  assertWindowsWriteSupport();
  expect(close).toHaveBeenCalledOnce();
  expect(functions.CreateFileW).not.toHaveBeenCalled();
});

it("rejects the startup probe when FFI exists but loading the Windows API is blocked", () => {
  const native = process.getBuiltinModule;
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
    id === "node:ffi"
      ? {
          dlopen: () => {
            throw new Error("Permission denied");
          },
        }
      : native(id)) as typeof process.getBuiltinModule);
  expect(assertWindowsWriteSupport).toThrow("node:ffi and kernel32.dll");
});

it("holds no-follow Windows directory handles until the write completes", async () => {
  const { functions, handles, close } = simulateWindows();
  fs.lstat.mockRejectedValueOnce(Object.assign(new Error("Missing"), { code: "ENOENT" }));
  const result = await withWindowsWriteParent("C:\\work\\nested\\file.txt", async (parent) => {
    expect([...handles.values()]).toEqual(["C:\\", "C:\\work", "C:\\work\\nested"]);
    return parent;
  });
  expect(result).toBe("C:\\work\\nested");
  expect(fs.mkdir).toHaveBeenCalledWith("C:\\work");
  expect(functions.CreateFileW).toHaveBeenCalledWith(
    expect.any(Buffer),
    0xa0,
    1,
    0n,
    3,
    0x02200000,
    0n,
  );
  expect(handles.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("rejects a Windows reparse point before creating descendants and closes every handle", async () => {
  const { handles, close } = simulateWindows("C:\\work");
  const save = vi.fn();
  await expect(withWindowsWriteParent("C:\\work\\nested\\file.txt", save)).rejects.toThrow(
    "ordinary",
  );
  expect(save).not.toHaveBeenCalled();
  expect(fs.mkdir).not.toHaveBeenCalled();
  expect(handles.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("refuses Windows saves when the native directory guard is unavailable", async () => {
  const native = process.getBuiltinModule;
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
    id === "node:ffi" ? undefined : native(id)) as typeof process.getBuiltinModule);
  expect(assertWindowsWriteSupport).toThrow("node:ffi and kernel32.dll");
  const save = vi.fn();
  await expect(withWindowsWriteParent("C:\\work\\new.txt", save)).rejects.toThrow("node:ffi");
  expect(save).not.toHaveBeenCalled();
  expect(fs.mkdir).not.toHaveBeenCalled();
});

it.each(["C:\\work\\file:stream", "C:\\work\\NUL", "C:\\docs.\\file", "\\\\share\\root\\file"])(
  "rejects ambiguous Windows names before touching the filesystem: %s",
  async (target) => {
    await expect(withWindowsWriteParent(target, vi.fn())).rejects.toThrow("Unsupported");
    expect(fs.lstat).not.toHaveBeenCalled();
  },
);

it("pins the Windows clone directory and uses the full volume and file ID", async () => {
  const { functions, handles, close } = simulateWindows();
  fs.lstat
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(Object.assign(new Error("Missing"), { code: "ENOENT" }));
  const target = "C:\\work\\checkout";
  const pin = await openPinnedWindowsDirectory(target, true);
  try {
    expect(pin.directory).toBe(target);
    expect(fs.mkdir).toHaveBeenCalledWith(target);
    expect([...handles.values()]).toEqual(["C:\\", "C:\\work", target]);
    expect(functions.GetFileInformationByHandleEx).toHaveBeenLastCalledWith(
      3n,
      18,
      expect.any(Buffer),
      24,
    );
    const id = Buffer.from(pin.identity, "hex");
    expect(id.readBigUInt64LE()).toBe(123n);
    expect(id.readBigUInt64LE(16)).toBe(456n);
  } finally {
    await pin.close();
  }
  expect(handles.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("never creates a missing directory on a Windows clone recheck", async () => {
  const { handles, close } = simulateWindows();
  fs.lstat.mockRejectedValueOnce(Object.assign(new Error("Missing"), { code: "ENOENT" }));
  await expect(openPinnedWindowsDirectory("C:\\work", false)).rejects.toThrow("Missing");
  expect(fs.mkdir).not.toHaveBeenCalled();
  expect(handles.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("refuses a reparse point at the Windows clone destination itself", async () => {
  const target = "C:\\work\\checkout";
  const { handles, close } = simulateWindows(target);
  await expect(openPinnedWindowsDirectory(target, false)).rejects.toSatisfy(
    isMissingOrDisallowedDirectory,
  );
  expect(handles.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("closes every handle if Windows cannot report a file ID", async () => {
  const { functions, handles, close } = simulateWindows();
  const native = functions.GetFileInformationByHandleEx.getMockImplementation()!;
  functions.GetFileInformationByHandleEx.mockImplementation((h, type, output) =>
    type === 18 ? 0 : native(h, type, output),
  );
  const attempt = openPinnedWindowsDirectory("C:\\work", false);
  await expect(attempt).rejects.toThrow("identify");
  await expect(attempt).rejects.not.toSatisfy(isMissingOrDisallowedDirectory);
  expect(handles.size).toBe(0);
  expect(close).toHaveBeenCalledOnce();
});

it("attempts every Windows directory close and reports failed cleanup after saving", async () => {
  const { functions, close } = simulateWindows();
  functions.CloseHandle.mockReturnValueOnce(0);
  const save = vi.fn(async () => "saved");
  await expect(withWindowsWriteParent("C:\\work\\new.txt", save)).rejects.toThrow("cleanup failed");
  expect(save).toHaveBeenCalledOnce();
  expect(functions.CloseHandle).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
});

it("denies delete sharing on the retained Windows writer and reports release errors", () => {
  const { functions, close } = simulateWindows();
  const release = pinSavedWindowsFile("C:\\work\\saved.txt");
  expect(functions.CreateFileW).toHaveBeenCalledWith(
    expect.any(Buffer),
    0x82,
    3,
    0n,
    3,
    0x00200000,
    0n,
  );
  functions.CloseHandle.mockReturnValueOnce(0);
  expect(release).toThrow("cleanup failed");
  expect(close).toHaveBeenCalledOnce();
});
