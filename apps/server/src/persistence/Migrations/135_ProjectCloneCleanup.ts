import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A deletion outcome, never a queue of filesystem work. Do not retain clone
  // URLs, paths, directory identities, or privileges in the receipt.
  yield* sql`
    CREATE TABLE project_clone_cleanup (
      project_id TEXT PRIMARY KEY NOT NULL,
      command_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('unknown', 'removed', 'refused', 'failed')),
      show_root INTEGER NOT NULL CHECK (show_root IN (0, 1))
    )
  `;
});
