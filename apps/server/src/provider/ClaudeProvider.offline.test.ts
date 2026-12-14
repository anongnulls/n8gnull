import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { checkClaudeProviderOffline } from "./ClaudeProvider.ts";

const decodeClaudeSettingsForTest = Schema.decodeEffect(ClaudeSettings);

describe("ClaudeProvider offline cold-boot probe", () => {
  it.effect("detects the binary without inferring sign-in from a local file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-claude-offline-" });
      const binDir = path.join(tmpDir, "bin");
      const claudeDir = path.join(tmpDir, ".claude");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.makeDirectory(claudeDir, { recursive: true });
      const claudeBin = path.join(binDir, "claude");
      yield* fs.writeFileString(claudeBin, "#!/bin/sh\nexit 99\n");
      yield* fs.chmod(claudeBin, 0o755);

      const settings = yield* decodeClaudeSettingsForTest({ enabled: true, homePath: claudeDir });

      const missing = yield* checkClaudeProviderOffline(settings, { PATH: "" });
      assert.strictEqual(missing.installed, false);
      assert.strictEqual(missing.status, "error");

      const foundNoAuth = yield* checkClaudeProviderOffline(settings, { PATH: binDir });
      assert.strictEqual(foundNoAuth.installed, true);
      assert.strictEqual(foundNoAuth.status, "ready");
      assert.strictEqual(foundNoAuth.auth.status, "unknown");

      yield* fs.writeFileString(path.join(claudeDir, ".credentials.json"), "{}");
      const foundWithAuth = yield* checkClaudeProviderOffline(settings, { PATH: binDir });
      assert.strictEqual(foundWithAuth.installed, true);
      assert.strictEqual(foundWithAuth.status, "ready");
      assert.strictEqual(foundWithAuth.auth.status, "unknown");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.HomeDirectory, "/nonexistent-home-for-test"),
      Effect.provide(NodeServices.layer),
    ),
  );
});
