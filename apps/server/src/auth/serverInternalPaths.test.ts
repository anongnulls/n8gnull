import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { makeIsServerInternalPath } from "./serverInternalPaths.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "internal-paths-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "protects mixed-case SQLite state and its sidecars without hiding neighboring files",
  () =>
    Effect.gen(function* () {
      const { stateDir, baseDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const check = yield* makeIsServerInternalPath;
      for (const name of ["STATE.SQLITE", "state.sQLiTe-wal"]) {
        const file = path.join(stateDir, name);
        yield* fs.writeFileString(file, "fixture");
        expect(yield* check(file)).toBe(true);
      }
      for (const file of [
        path.join(baseDir, "notes.txt"),
        path.join(baseDir, "user.sqlite"),
        path.join(stateDir, "notes.txt"),
      ]) {
        yield* fs.writeFileString(file, "fixture");
        expect(yield* check(file)).toBe(false);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!symlinksSupported)(
  "checks both the requested path and the resolved symlink target",
  () =>
    Effect.gen(function* () {
      const { baseDir, secretsDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(secretsDir, { recursive: true });
      const check = yield* makeIsServerInternalPath;
      const privateFile = path.join(secretsDir, "private.txt");
      const publicFile = path.join(baseDir, "public.txt");
      yield* fs.writeFileString(privateFile, "fixture");
      yield* fs.writeFileString(publicFile, "fixture");
      const inbound = path.join(baseDir, "inbound");
      const outbound = path.join(secretsDir, "outbound");
      const ordinary = path.join(baseDir, "ordinary");
      yield* fs.symlink(privateFile, inbound);
      yield* fs.symlink(publicFile, outbound);
      yield* fs.symlink(publicFile, ordinary);
      expect(yield* check(inbound)).toBe(true);
      expect(yield* check(outbound)).toBe(true);
      expect(yield* check(ordinary)).toBe(false);
    }).pipe(Effect.provide(layer)),
);
