import type { ServerAuthPolicy } from "@t3tools/contracts";
import type * as ServerConfig from "../config.ts";
import { isRemoteReachableHost } from "./utils.ts";

/** The auth policy a server started with `config` runs under. */
export function resolveServerAuthPolicy(
  config: Pick<ServerConfig.ServerConfig["Service"], "mode" | "host">,
): ServerAuthPolicy {
  if (isRemoteReachableHost(config.host)) return "remote-reachable";
  return config.mode === "desktop" ? "desktop-managed-local" : "loopback-browser";
}
