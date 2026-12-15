import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import packageJson from "../package.json" with { type: "json" };
import {
  activeTunnelUrl,
  desktopForwardArgs,
  readOrCreateLauncherId,
  resolveRemoteCliRunner,
} from "./desktopSshRoutes.ts";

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

it.effect("terminates SSH options before a port-forward destination", () =>
  Effect.gen(function* () {
    for (const alias of ["dev", "-option"]) {
      const args = yield* desktopForwardArgs(
        { alias, hostname: "dev", username: null, port: null },
        5000,
        8000,
      );
      assert.include(args, "BatchMode=yes");
      assert.deepEqual(args.slice(-4), ["-L", "127.0.0.1:5000:127.0.0.1:8000", "--", alias]);
    }
  }),
);

it("sends native bootstrap requests only to the active tunnel for the advertised proxy", () => {
  const proxy = {
    httpBaseUrl: "http://127.0.0.1:5000/",
    wsBaseUrl: "ws://127.0.0.1:5000/",
    upstreamBaseUrl: "http://127.0.0.1:8000/",
    close: async () => {},
  };
  assert.equal(activeTunnelUrl([proxy], "http://127.0.0.1:5000"), proxy.upstreamBaseUrl);
  assert.isUndefined(activeTunnelUrl([proxy], proxy.upstreamBaseUrl));
  assert.isUndefined(activeTunnelUrl([proxy], "http://127.0.0.1:4999"));
  assert.isUndefined(activeTunnelUrl([], proxy.httpBaseUrl));
});
