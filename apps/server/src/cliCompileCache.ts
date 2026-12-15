// @effect-diagnostics nodeBuiltinImport:off -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

export function enableCliCompileCache(): void {
  try {
    if (process.env.APPIMAGE) return;
    const cacheRoot = NodePath.resolve(
      process.env.N8GNULL_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".n8gnull"),
    );
    const directory = NodePath.join(cacheRoot, "compile-cache");
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const entry = process.argv[1];
    if (
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Cache setup precedes the CLI runtime.
      process.platform === "darwin" &&
      entry?.endsWith("/Contents/Resources/server/bin.mjs") &&
      process.execPath === NodePath.resolve(NodePath.dirname(entry), "../../Helpers/node") &&
      enablePreparedServerCache(entry, directory)
    ) {
      return;
    }
    NodeModule.enableCompileCache(directory);
  } catch {}
}
