import { assertDarwinDirectorySupport, darwinDirectoryRequirement } from "./darwinDirectory.ts";
import { assertWindowsWriteSupport } from "./windowsWrite.ts";

/** All launch modes use the server process's own runtime. Missing bindings
 * disable only the operations that need them, which must still obtain their
 * own handles and refuse access on failure. */
export function nativeDirectoryWarning(platform: NodeJS.Platform): string | null {
  try {
    if (platform === "darwin") assertDarwinDirectorySupport();
    if (platform === "win32") assertWindowsWriteSupport();
    return null;
  } catch {
    return platform === "darwin"
      ? darwinDirectoryRequirement
      : "Windows saves and clones require node:ffi and kernel32.dll. Use the standard Node.js 26.15.0 build with FFI available.";
  }
}
