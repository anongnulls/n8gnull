// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export function enableCliCompileCache(): void {
  try {
    if (process.env.APPIMAGE) return;
    const cacheRoot = NodePath.resolve(
      process.env.N8GNULL_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".n8gnull"),
    );
    const directory = NodePath.join(cacheRoot, "compile-cache");
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    NodeModule.enableCompileCache(directory);
  } catch {}
}
