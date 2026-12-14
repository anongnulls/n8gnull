import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, runMigrations } from "../Migrations.ts";

const createdAt = "2026-12-01T00:00:00.000Z";

it.effect("upgrades a closed 133 database across pages and reopens it read-only", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "upgrade.sqlite");
    const payload = JSON.stringify({ text: String.raw`See [v1\.2 \#3](https://example.test/n)` });

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      // One more than a page. Insert in reverse key order to catch rowid-based cursors.
      yield* sql`
        WITH RECURSIVE ids(n) AS (VALUES(501) UNION ALL SELECT n - 1 FROM ids WHERE n > 1)
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        )
        SELECT printf('message-%04d', n), 'thread:links', 'user', 0,
               ${createdAt}, ${createdAt}, ${payload}, NULL FROM ids
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

    const applied = yield* runMigrations().pipe(
      Effect.provide(NodeSqliteClient.layer({ filename })),
    );
    assert.deepStrictEqual(applied[0], [134, "RefreshLinkLabelSearchText"]);

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
      const [row] = yield* sql<{ readonly matches: number }>`
        SELECT COUNT(*) AS matches
        FROM orchestration_v2_message_search
        JOIN orchestration_v2_projection_messages AS m
          ON m.rowid = orchestration_v2_message_search.rowid
        WHERE orchestration_v2_message_search MATCH '"v1.2 #3"' AND m.payload_json = ${payload}
      `;
      assert.strictEqual(row!.matches, 501);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "134_RefreshLinkLabelSearchText",
  (it) => {
    it.effect("re-indexes messages stored before link labels decoded every escape", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 133 });
        // As the previous release stored them: escapes it did not decode left search_text NULL.
        const insertMessage = (messageId: string, text: string, searchText: string | null) => sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
          ) VALUES (
            ${messageId}, 'thread:links', 'user', 0, ${createdAt}, ${createdAt},
            ${JSON.stringify({ text })}, ${searchText}
          )
        `;
        yield* insertMessage("escaped", String.raw`See [v1\.2 \#3](https://release.dev/n)`, null);
        yield* insertMessage(
          "partly-decoded",
          String.raw`Updated [posts.\$postId\_x.tsx](https://example.test/source)`,
          String.raw`Updated posts.\$postId_x.tsx`,
        );
        yield* insertMessage("plain", "See [notes](https://example.test/notes)", null);
        const indexed = (phrase: string) =>
          sql<{ readonly message_id: string }>`
            SELECT messages.message_id
            FROM orchestration_v2_message_search AS search
            INNER JOIN orchestration_v2_projection_messages AS messages
              ON messages.rowid = search.rowid
            WHERE orchestration_v2_message_search MATCH ${phrase}
          `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));
        assert.deepEqual(yield* indexed('"v1.2 #3"'), []);
        assert.deepEqual(yield* indexed('"posts.$postId_x.tsx"'), []);

        assert.isTrue(yield* hasPendingMigrations());
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 134 }), [
          [134, "RefreshLinkLabelSearchText"],
        ]);
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 134 }), []);

        assert.deepEqual(yield* indexed('"v1.2 #3"'), ["escaped"]);
        assert.deepEqual(yield* indexed('"posts.$postId_x.tsx"'), ["partly-decoded"]);
        const [plain] = yield* sql<{ readonly search_text: string | null }>`
          SELECT search_text FROM orchestration_v2_projection_messages WHERE message_id = 'plain'
        `;
        assert.isNull(plain!.search_text);
      }),
    );
  },
);
