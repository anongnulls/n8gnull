import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  cursorSlashSkillNames,
  discoverCursorSkills,
  hasCursorSkillMention,
  probeCursorSkills,
  readCursorInvokedSkill,
  rewriteCursorSkillMentions,
} from "./skills.ts";

const runNode = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

describe("Cursor skills", () => {
  it("discovers project, user, then built-in skills by precedence", async () =>
    await runNode(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const userHome = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-home-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const workspace = yield* fileSystem
          .makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-workspace-",
          })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const writeSkill = Effect.fn("writeCursorSkill")(function* (
          root: string,
          name: string,
          contents: string,
        ) {
          const skillDirectory = path.join(root, name);
          yield* fileSystem.makeDirectory(skillDirectory, { recursive: true });
          yield* fileSystem.writeFileString(path.join(skillDirectory, "SKILL.md"), contents);
        });

        yield* writeSkill(
          path.join(userHome, ".cursor", "skills"),
          "review",
          "---\ndescription: user review\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".agents", "skills", "nested"),
          "review",
          "---\nname: Review changes\ndescription: project review\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".cursor", "skills"),
          "internal",
          "---\nuser-invocable: false\n---\n",
        );
        yield* writeSkill(
          path.join(workspace, ".cursor", "skills"),
          "oversized",
          "x".repeat(1_000_001),
        );
        const builtinRoot = path.join(userHome, ".cursor", "skills-cursor");
        yield* writeSkill(builtinRoot, "loop", "---\ndescription: builtin loop\n---\n");
        yield* writeSkill(builtinRoot, "review", "---\ndescription: builtin review\n---\n");
        yield* writeSkill(builtinRoot, "ide-only", "---\nmetadata:\n  surfaces:\n    - ide\n---\n");
        yield* writeSkill(
          path.join(userHome, ".codex", "skills"),
          "host-codex-sentinel",
          "---\ndescription: host codex must not be discovered\n---\n",
        );
        yield* fileSystem.makeDirectory(path.join(workspace, ".codex"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(workspace, ".codex", "skills"),
          "not a directory",
        );

        const skills = yield* discoverCursorSkills(workspace, { HOME: userHome });
        expect(skills).toEqual([
          {
            name: "internal",
            path: path.join(workspace, ".cursor", "skills", "internal", "SKILL.md"),
            scope: "project",
            enabled: true,
            userInvocable: false,
          },
          {
            name: "loop",
            description: "builtin loop",
            path: path.join(builtinRoot, "loop", "SKILL.md"),
            scope: "system",
            enabled: true,
          },
          {
            name: "oversized",
            path: path.join(workspace, ".cursor", "skills", "oversized", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
          {
            name: "review",
            displayName: "Review changes",
            description: "project review",
            path: path.join(workspace, ".agents", "skills", "nested", "review", "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);
        expect(
          (yield* probeCursorSkills(workspace, { HOME: userHome }).pipe(Effect.result))._tag,
        ).toBe("Failure");
      }),
    ));

  it.skipIf(!symlinksSupported)(
    "treats a symlinked skill outside the root as a package boundary",
    async () =>
      await runNode(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const userHome = yield* fileSystem.makeTempDirectoryScoped({
            directory: NodeOS.tmpdir(),
            prefix: "cursor-skills-home-",
          });
          const workspace = yield* fileSystem
            .makeTempDirectoryScoped({
              directory: NodeOS.tmpdir(),
              prefix: "cursor-skills-workspace-",
            })
            .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
          const library = path.join(workspace, "library");
          const writeSkill = Effect.fn("writeCursorSkill")(function* (
            directory: string,
            contents: string,
          ) {
            yield* fileSystem.makeDirectory(directory, { recursive: true });
            yield* fileSystem.writeFileString(path.join(directory, "SKILL.md"), contents);
          });

          yield* writeSkill(path.join(library, "shared-review"), "---\ndescription: shared\n---\n");
          yield* writeSkill(path.join(library, "shared-review", "hidden"), "---\n---\n");
          const root = path.join(workspace, ".cursor", "skills");
          yield* fileSystem.makeDirectory(root, { recursive: true });
          yield* fileSystem.symlink(path.join(library, "shared-review"), path.join(root, "review"));

          const skills = yield* discoverCursorSkills(workspace, { HOME: userHome });
          expect(skills).toEqual([
            {
              name: "review",
              description: "shared",
              path: path.join(root, "review", "SKILL.md"),
              scope: "project",
              enabled: true,
            },
          ]);
          expect(
            (yield* probeCursorSkills(workspace, { HOME: userHome }).pipe(Effect.result))._tag,
          ).toBe("Success");
        }),
      ),
  );

  it.skipIf(!symlinksSupported)(
    "confines project discovery to the active workspace",
    async () =>
      await runNode(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const temp = yield* fs.makeTempDirectoryScoped();
          const workspace = path.join(temp, "project");
          const home = path.join(temp, "project-other");
          const outside = path.join(home, ".cursor", "skills");
          const local = path.join(workspace, ".cursor", "skills");
          yield* fs.makeDirectory(path.join(outside, "private"), { recursive: true });
          const source = path.join(outside, "private", "SKILL.md");
          yield* fs.writeFileString(source, "---\ndescription: private\n---");
          yield* fs.makeDirectory(path.join(local, "linked"), { recursive: true });
          yield* fs.symlink(source, path.join(local, "linked", "SKILL.md"));
          yield* fs.symlink(path.dirname(source), path.join(local, "escaped"));
          yield* fs.makeDirectory(path.join(workspace, ".agents"));
          yield* fs.symlink(outside, path.join(workspace, ".agents", "skills"));
          const alias = path.join(temp, "alias");
          yield* fs.symlink(home, alias);
          for (const cwd of [workspace, home, alias]) {
            const skills = yield* probeCursorSkills(cwd, { HOME: alias }).pipe(
              Effect.provideService(HostProcess.HomeDirectory, home),
            );
            expect(skills).toEqual([]);
          }
          yield* fs.makeDirectory(path.join(local, "cached"));
          const cachedPath = path.join(local, "cached", "SKILL.md");
          yield* fs.writeFileString(cachedPath, "---\ndisable-model-invocation: true\n---\nLocal");
          const [cached] = yield* discoverCursorSkills(workspace);
          expect(yield* readCursorInvokedSkill(cached!, workspace)).toContain("Local");
          yield* fs.remove(cachedPath);
          yield* fs.symlink(source, cachedPath);
          expect(yield* readCursorInvokedSkill(cached!, workspace)).toBeUndefined();
          const selected = yield* discoverCursorSkills(workspace, {
            CURSOR_DATA_DIR: path.dirname(outside),
          });
          expect(selected.map((skill) => [skill.name, skill.scope])).toEqual([["private", "user"]]);
        }),
      ),
  );

  it("rewrites only discovered skill mentions into Cursor slash invocations", () => {
    expect(hasCursorSkillMention("use $Review_Pr:V2 here")).toBe(true);
    expect(hasCursorSkillMention("please $review this")).toBe(true);
    expect(
      rewriteCursorSkillMentions("use $review, keep $HOME and 5$review", new Set(["review"])),
    ).toBe("use /review, keep $HOME and 5$review");
    expect(rewriteCursorSkillMentions("please $review this", new Set(["review"]))).toBe(
      "please /review this",
    );
    const rewritten = rewriteCursorSkillMentions("请用，$review。", new Set(["review"]));
    expect(rewritten).toBe("请用，/review。");
    expect(cursorSlashSkillNames(rewritten)).toEqual(new Set(["review"]));
  });
});
