import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import { runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// Only change the staged build's supported head. Both builds inspect the
// actual on-disk ledger through the same read-only preflight.
const build = vi.hoisted(() => ({ head: 134 }));
vi.mock(import("../persistence/databaseMigrationHead.ts"), async (load) => ({
  ...(await load()),
  get BUILD_MIGRATION_HEAD() {
    return build.head;
  },
}));

it.effect(
  "recovers a stopped profile after migration 135 with a compatible build or a matched copy",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "service-recovery-" });
      const profile = path.join(root, "profile");
      const backup = path.join(root, "before");
      const upgraded = path.join(root, "upgraded");
      const database = (directory: string) => path.join(directory, "userdata", "statev2.sqlite");
      const preflight = (directory: string, head: number) => {
        build.head = head;
        return runServicePreflight({
          databasePath: database(directory),
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        });
      };
      const write = (head: number, label: string) =>
        Effect.gen(function* () {
          yield* runMigrations({ toMigrationInclusive: head });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE IF NOT EXISTS recovery_notes (label TEXT)`;
          yield* sql`INSERT INTO recovery_notes VALUES (${label})`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: database(profile) })));
      const notes = (directory: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`PRAGMA integrity_check`).toEqual([{ integrity_check: "ok" }]);
          return yield* sql`SELECT label FROM recovery_notes ORDER BY rowid`;
        }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: database(directory), readonly: true })),
        );

      yield* fs.makeDirectory(path.dirname(database(profile)), { recursive: true });
      const settings = path.join(profile, "userdata", "settings.json");
      yield* fs.writeFileString(settings, "{}");
      yield* write(134, "before");
      // The writer's layer is closed before each copy or rename.
      yield* fs.copy(profile, backup);
      expect(preflight(backup, 134).status).toBe("ready");
      yield* write(135, "after");
      yield* fs.writeFileString(settings, '{"changed":true}');

      expect(preflight(profile, 134)).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("135_ProjectCloneCleanup"),
      });
      expect(preflight(profile, 135).status).toBe("ready");
      yield* fs.rename(profile, upgraded);
      yield* fs.copy(backup, profile);
      expect(preflight(profile, 134).status).toBe("ready");
      expect(yield* fs.readFileString(settings)).toBe("{}");
      expect(yield* notes(profile)).toEqual([{ label: "before" }]);
      expect(yield* notes(upgraded)).toEqual([{ label: "before" }, { label: "after" }]);
    }).pipe(Effect.provide(NodeServices.layer)),
);
