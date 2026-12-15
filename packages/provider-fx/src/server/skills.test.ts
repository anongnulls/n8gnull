import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverFxSkills } from "./skills.ts";

describe("discoverFxSkills", () => {
  it.effect("lists only the selected workspace and isolated FX_HOME in fx order", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fx-skills-host-" });
      const parent = path.join(host, "projects");
      const workspace = path.join(parent, "app");
      const home = path.join(host, "provider", "home");
      const fxHome = path.join(host, "provider", "fx");
      yield* fileSystem.makeDirectory(home, { recursive: true });
      const writeSkill = (root: string, name: string) =>
        fileSystem
          .makeDirectory(path.join(root, name), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(root, name, "SKILL.md"),
                `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody.\n`,
              ),
            ),
          );
      yield* writeSkill(path.join(workspace, ".claude/skills"), "workspace-claude");
      yield* writeSkill(path.join(workspace, ".fx/skills"), "workspace-fx");
      yield* writeSkill(path.join(parent, ".agents/skills"), "parent-agents");
      yield* writeSkill(path.join(parent, "skills"), "parent-shared");
      yield* writeSkill(path.join(host, ".claude/skills"), "host-claude");
      yield* writeSkill(path.join(host, ".fx/skills"), "host-fx");
      yield* writeSkill(path.join(host, "skills"), "host-shared");
      yield* writeSkill(path.join(fxHome, "skills"), "isolated-fx");

      const names = (environment: NodeJS.ProcessEnv, cwd = workspace) =>
        discoverFxSkills({ cwd, environment }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, host),
          Effect.map((skills) => skills.map((skill) => skill.name)),
        );
      assert.deepEqual(yield* names({ HOME: home, FX_HOME: fxHome }), [
        "isolated-fx",
        "workspace-fx",
        "workspace-claude",
      ]);
      const alias = path.join(parent, "home-link");
      yield* fileSystem.symlink(host, alias);
      for (const cwd of [host, alias]) {
        assert.deepEqual(yield* names({ HOME: home, FX_HOME: fxHome }, cwd), ["isolated-fx"]);
      }
      assert.deepEqual(yield* names({ HOME: home }), ["workspace-fx", "workspace-claude"]);
      assert.deepEqual(yield* names({ FX_HOME: fxHome }), [
        "isolated-fx",
        "workspace-fx",
        "workspace-claude",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps local aliases and excludes links that leave the workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "fx-skills-links-" });
      const cwd = path.join(root, "app");
      const outside = path.join(root, "app-other");
      const skills = path.join(cwd, "skills");
      const document = (name: string) => `---\nname: ${name}\n---\n`;
      yield* fs.makeDirectory(path.join(skills, "linked-file"), { recursive: true });
      yield* fs.makeDirectory(path.join(cwd, "shared"), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "shared", "SKILL.md"), document("inside"));
      yield* fs.symlink(path.join(cwd, "shared"), path.join(skills, "linked-local"));
      const external = path.join(outside, "skills", "hidden");
      yield* fs.makeDirectory(external, { recursive: true });
      yield* fs.writeFileString(path.join(external, "SKILL.md"), document("outside"));
      yield* fs.symlink(outside, path.join(cwd, ".agents"));
      yield* fs.symlink(external, path.join(skills, "linked-folder"));
      yield* fs.symlink(
        path.join(external, "SKILL.md"),
        path.join(skills, "linked-file", "SKILL.md"),
      );
      const fxHome = path.join(root, "managed");
      yield* fs.symlink(outside, fxHome);
      const found = yield* discoverFxSkills({ cwd, environment: { HOME: root, FX_HOME: fxHome } });
      assert.deepEqual(
        found.map((skill) => skill.name),
        ["inside"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
