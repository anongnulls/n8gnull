// @effect-diagnostics nodeBuiltinImport:off -- Optional user-installed @cursor/sdk loads from disk via createRequire.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import type { CursorSdkModule, CursorSqliteModule } from "./cursorSdkTypes.ts";

const defaultRequire = NodeModule.createRequire(import.meta.url);
let sdk: CursorSdkModule | undefined;
let sqlite: CursorSqliteModule | undefined;

export type CursorSdkErrorKind = "AuthenticationError" | "ConfigurationError" | "CursorSdkError";

const CURSOR_SDK_ERROR_KIND = Symbol.for("@t3tools/provider-cursor/sdkErrorKind");

export function tagCursorSdkError(error: Error, kind: CursorSdkErrorKind): Error {
  Reflect.set(error, CURSOR_SDK_ERROR_KIND, kind);
  return error;
}

function makeMissingCursorSdkError(subpath?: string): Error {
  const pkg = subpath ? `@cursor/sdk/${subpath}` : "@cursor/sdk";
  const error = new Error(
    `Optional ${pkg} is not bundled with n8gnull. Install @cursor/sdk locally under Cursor's Terms of Service and set N8GNULL_CURSOR_SDK_PATH (or make @cursor/sdk resolvable on NODE_PATH) to enable the Cursor provider.`,
  );
  error.name = "ConfigurationError";
  return tagCursorSdkError(error, "ConfigurationError");
}

function resolveUserCursorSdk(subpath?: "sqlite"): unknown {
  const explicitPath = process.env.N8GNULL_CURSOR_SDK_PATH?.trim();
  if (explicitPath) {
    const resolved = NodePath.resolve(explicitPath);
    if (!NodeFS.existsSync(resolved)) {
      throw makeMissingCursorSdkError(subpath);
    }
    const stat = NodeFS.statSync(resolved);
    if (stat.isDirectory()) {
      const localRequire = NodeModule.createRequire(NodePath.join(resolved, "package.json"));
      const candidate = subpath ? `./${subpath}` : ".";
      try {
        return localRequire(candidate);
      } catch {
        const pkgName = subpath ? `@cursor/sdk/${subpath}` : "@cursor/sdk";
        return localRequire(pkgName);
      }
    }
    if (subpath) {
      const siblingDir = NodePath.dirname(resolved);
      const localRequire = NodeModule.createRequire(NodePath.join(siblingDir, "package.json"));
      return localRequire(NodePath.join(siblingDir, `${subpath}.js`));
    }
    return defaultRequire(resolved);
  }

  const specifier = subpath ? "@cursor/sdk/sqlite" : "@cursor/sdk";
  try {
    return defaultRequire(specifier);
  } catch (cause) {
    const code =
      typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined;
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
      throw makeMissingCursorSdkError(subpath);
    }
    throw cause;
  }
}

export function isCursorSdkInstalled(): boolean {
  if (sdk !== undefined) return true;
  const explicitPath = process.env.N8GNULL_CURSOR_SDK_PATH?.trim();
  if (explicitPath) {
    return NodeFS.existsSync(NodePath.resolve(explicitPath));
  }
  try {
    defaultRequire.resolve("@cursor/sdk");
    return true;
  } catch {
    return false;
  }
}

export function loadCursorSdk(): CursorSdkModule {
  if (sdk !== undefined) return sdk;
  const start = performance.now();
  sdk = resolveUserCursorSdk() as CursorSdkModule;
  if (process.env.N8GNULL_STARTUP_PROFILE_DIR) {
    performance.measure("provider.cursor.importSdk", { start });
  }
  return sdk;
}

export function loadCursorSqlite(): CursorSqliteModule {
  if (sqlite !== undefined) return sqlite;
  const start = performance.now();
  sqlite = resolveUserCursorSdk("sqlite") as CursorSqliteModule;
  if (process.env.N8GNULL_STARTUP_PROFILE_DIR) {
    performance.measure("provider.cursor.importSqliteStore", { start });
  }
  return sqlite;
}

export function getCursorSdkErrorKind(cause: unknown): CursorSdkErrorKind | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const tagged = Reflect.get(cause, CURSOR_SDK_ERROR_KIND);
  if (
    tagged === "AuthenticationError" ||
    tagged === "ConfigurationError" ||
    tagged === "CursorSdkError"
  ) {
    return tagged;
  }
  if (isCursorSdkError(cause, "AuthenticationError")) return "AuthenticationError";
  if (isCursorSdkError(cause, "ConfigurationError")) return "ConfigurationError";
  if (isCursorSdkError(cause, "CursorSdkError")) return "CursorSdkError";
  return undefined;
}

// Error classification must not initialize the SDK when the load itself failed.
export function isCursorSdkError<K extends CursorSdkErrorKind>(
  cause: unknown,
  kind: K,
): cause is Error {
  if (typeof cause === "object" && cause !== null) {
    const tagged = Reflect.get(cause, CURSOR_SDK_ERROR_KIND);
    if (
      tagged === kind ||
      (kind === "CursorSdkError" &&
        (tagged === "AuthenticationError" || tagged === "ConfigurationError"))
    ) {
      return true;
    }
  }
  return sdk !== undefined && typeof sdk[kind] === "function" && cause instanceof sdk[kind];
}
