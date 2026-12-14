import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import packageJson from "../package.json" with { type: "json" };
import { readOrCreateLauncherId, resolveRemoteCliRunner } from "./desktopSshRoutes.ts";

it("hands the SSH launcher a runner pinned to this server's release", () => {
  const runner = resolveRemoteCliRunner();
  assert.strictEqual(runner.archiveVersion, packageJson.version);
  // Without a runner the launch script builder throws before ssh ever runs.
  const script = SshTunnel.buildRemoteLaunchScript(runner);
  assert.include(script, `runtime/versions/$T3_ARCHIVE_VERSION/n8gnull`);
  assert.include(script, `T3_ARCHIVE_VERSION='${packageJson.version}'`);
});

it.effect("keeps one launcher id across reads", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "n8gnull-launcher-id-" });
    const file = path.join(dir, "ssh-launcher-id");
    const first = yield* readOrCreateLauncherId(file);
    const second = yield* readOrCreateLauncherId(file);
    assert.match(first ?? "", /^[0-9a-f]{32}$/u);
    assert.strictEqual(second, first);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
