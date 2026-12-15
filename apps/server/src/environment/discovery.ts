import {
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";

import { MAX_SOCKET_ACK_WINDOW } from "@t3tools/shared/socketFrameParts";
import packageJson from "../../package.json" with { type: "json" };

// Pairing and peer compatibility are negotiated before a session exists.
export const discoveryCapabilities = {
  repositoryIdentity: true,
  connectionProbe: true,
  accessTokenRenewal: true,
  sessionKeyPairing: true,
  peerLinks: false,
  peerLinkPairingCodes: false,
  shellThreadFamilies: true,
  shellOlderSettled: true,
  runScopedThreadWait: true,
  wsAckWindow: MAX_SOCKET_ACK_WINDOW,
  mcpModeLimitHeader: true,
  linkFence: false,
  linkThreadStream: false,
  linkClientPairing: false,
  linkPairingForLink: false,
} as const;

// Build public metadata from the pairing identity and protocol versions. The authenticated
// workspace still gets the configured name, machine details and local settings.
export function discoveryDescriptor(
  environmentId: EnvironmentId,
  databaseMigration: number | undefined,
): ExecutionEnvironmentDescriptor {
  const hint = /^[0-9a-f]{8}-/i.exec(environmentId)?.[0].slice(0, 8);
  return {
    environmentId,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
    label: hint ? `Computer ${hint}` : "Computer",
    serverVersion: packageJson.version,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    platform: { os: "unknown", arch: "other" },
    capabilities: discoveryCapabilities,
  };
}
