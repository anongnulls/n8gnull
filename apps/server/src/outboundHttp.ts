/* oxlint-disable t3code/no-global-process-runtime -- Preload network bootstrap runs outside Effect runtime. */
import * as NodeNet from "node:net";

import { installEgressFirewall } from "@t3tools/shared/security/egressFirewall";

/**
 * n8gnull zero-egress outboundHttp module.
 * Deletes upstream's EnvHttpProxyAgent completely and ensures the preload-level
 * loopback-only egress firewall remains active.
 */

export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

export function installHttp1FetchDispatcher(): void {
  // Re-assert loopback-only firewall (never installs EnvHttpProxyAgent).
  installEgressFirewall();
}

export function keepOutboundFetchOnHttp1(): void {
  installEgressFirewall();
}

type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

export function ignoreMacosTypeOfServiceEinval(
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
