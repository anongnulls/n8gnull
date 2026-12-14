// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { writeFileExclusive0600 } from "@t3tools/shared/security/localVault";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ServerConfig } from "./config.ts";

export function withDesktopAttachSecret(config: ServerConfig["Service"]): ServerConfig["Service"] {
  if (
    config.mode !== "web" ||
    config.privateNetworkOnly ||
    config.tailscaleServeEnabled ||
    config.devUrl ||
    config.devAuthToken ||
    config.desktopBootstrapSecret !== undefined ||
    config.desktopBootstrapToken !== undefined ||
    (config.host !== undefined &&
      !["127.0.0.1", "::1", "[::1]", "localhost"].includes(config.host.toLowerCase()))
  )
    return config;
  return { ...config, desktopAttachSecret: NodeCrypto.randomBytes(64).toString("hex") };
}

export const DESKTOP_ATTACH_SECRET_FILE = "desktop-attach-secret";

export const DesktopAttachSecretPayload = Schema.Struct({
  pid: Schema.Int,
  desktopBootstrapSecret: Schema.String,
});

const encodeAttachSecret = Schema.encodeEffect(Schema.fromJsonString(DesktopAttachSecretPayload));

export const desktopAttachSecretPath = (path: Path.Path, stateDir: string): string =>
  path.join(stateDir, DESKTOP_ATTACH_SECRET_FILE);

/** Atomically writes `desktop-attach-secret` as an owner-only (`0600`) regular file. */
export const writeDesktopAttachSecret = Effect.fn("writeDesktopAttachSecret")(function* (input: {
  readonly stateDir: string;
  readonly pid: number;
  readonly desktopBootstrapSecret: string;
}) {
  const path = yield* Path.Path;
  const targetPath = desktopAttachSecretPath(path, input.stateDir);
  const payload = yield* encodeAttachSecret({
    pid: input.pid,
    desktopBootstrapSecret: input.desktopBootstrapSecret,
  });
  // @effect-diagnostics-next-line effectTryWithoutCatch:off -- Surface filesystem write failure directly.
  yield* Effect.try(() => {
    const suffix = NodeCrypto.randomBytes(12).toString("hex");
    const tempPath = `${targetPath}.${input.pid}.${suffix}.tmp`;
    try {
      writeFileExclusive0600(tempPath, Buffer.from(payload, "utf8"));
      NodeFS.renameSync(tempPath, targetPath);
    } catch (error) {
      try {
        NodeFS.unlinkSync(tempPath);
      } catch {
        // Ignore cleanup failure.
      }
      throw error;
    }
  });
  return targetPath;
});
