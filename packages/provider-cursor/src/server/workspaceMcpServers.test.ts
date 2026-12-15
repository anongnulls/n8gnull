import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { cursorWorkspaceMcpServers } from "./workspaceMcpServers.ts";

it.effect.skipIf(!symlinksSupported)(
  "confines automatic project MCP discovery while retaining isolated provider settings",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fs.makeTempDirectoryScoped();
      const home = path.join(temp, "project-other");
      const project = path.join(temp, "project");
      const isolated = path.join(temp, "isolated");
      const config = (name: string) =>
        JSON.stringify({
          mcpServers: { [name]: { command: "node", args: ["${workspaceFolder}/example.mjs"] } },
        });
      const load = (cwd: string, includeProject = true) =>
        cursorWorkspaceMcpServers(cwd, { CURSOR_DATA_DIR: isolated }, { includeProject }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.map((servers) => Object.keys(servers).sort()),
        );
      const homeRoot = path.join(home, ".cursor");
      const projectRoot = path.join(project, ".cursor");
      const file = path.join(projectRoot, "mcp.json");
      yield* fs.makeDirectory(homeRoot, { recursive: true });
      yield* fs.makeDirectory(isolated);
      yield* fs.makeDirectory(project);
      yield* fs.writeFileString(path.join(homeRoot, "mcp.json"), config("outside"));
      yield* fs.writeFileString(path.join(isolated, "mcp.json"), config("user"));
      yield* fs.symlink(homeRoot, projectRoot);
      assert.deepEqual(yield* load(project), ["user"]);
      yield* fs.remove(projectRoot);
      yield* fs.makeDirectory(projectRoot);
      yield* fs.symlink(path.join(homeRoot, "mcp.json"), file);
      assert.deepEqual(yield* load(project), ["user"]);
      const alias = path.join(temp, "alias");
      yield* fs.symlink(home, alias);
      assert.deepEqual(yield* load(alias), ["user"]);
      yield* fs.remove(file);
      const local = path.join(project, "config.json");
      yield* fs.writeFileString(local, config("project"));
      yield* fs.symlink(local, file);
      assert.deepEqual(yield* load(project), ["project", "user"]);
      assert.deepEqual(yield* load(project, false), ["user"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
