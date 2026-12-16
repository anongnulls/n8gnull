import type { DiscoveredLocalServer } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergeServers } from "./useDiscoveredLocalServers";

const scannerServer = (
  overrides: Partial<DiscoveredLocalServer & { requestedUrl: string }>,
): DiscoveredLocalServer & { requestedUrl: string } => ({
  host: "localhost",
  port: 5173,
  url: "http://localhost:5173",
  requestedUrl: overrides.url ?? "http://localhost:5173",
  processName: "vite",
  pid: 1234,
  terminal: null,
  ...overrides,
});

describe("mergeServers", () => {
  it("enriches a configured entry with live process metadata when scanner sees it", () => {
    const result = mergeServers({
      scanner: [scannerServer({ port: 5173, processName: "node", pid: 9999 })],
      configuredUrls: ["http://localhost:5173"],
    });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      port: 5173,
      source: "configured",
      processName: "node",
      pid: 9999,
    });
  });

  it.each(["127.0.0.1"])(
    "matches configured loopback alias %s to a live localhost server",
    (host) => {
      const result = mergeServers({
        scanner: [
          scannerServer({ requestedUrl: `http://localhost:5173/dashboard?mode=test#results` }),
        ],
        configuredUrls: [`http://${host}:5173/dashboard?mode=test#results`],
      });
      expect(result).toHaveLength(1);
      expect(result[0]?.source).toBe("configured");
      expect(result[0]?.requestedUrl).toBe("http://localhost:5173/dashboard?mode=test#results");
    },
  );
});

it("keeps a configured navigation target when active probing was withheld", () => {
  const configured = "http://127.0.0.1:5173/dashboard?mode=test#results";
  const result = mergeServers({
    scanner: [scannerServer({ probeStatus: "not-probed" })],
    configuredUrls: [configured],
    configuredUrlProbing: true,
  });
  expect(result[0]).toMatchObject({
    source: "configured",
    requestedUrl: configured,
    probeStatus: "not-probed",
  });
});

it.each(["failed", "succeeded"] as const)(
  "uses the first requested path unless a later approved probe succeeded (%s)",
  (probeStatus) => {
    const first = "http://127.0.0.1:5173/docs?mode=test#intro";
    const approved = "http://localhost:5173/docs?mode=other";
    const result = mergeServers({
      scanner: [scannerServer({ url: approved, probeStatus })],
      configuredUrls: ["http://localhost:3001/unrelated", first, approved],
      configuredUrlProbing: true,
    });
    expect(result[0]).toMatchObject({
      source: "configured",
      requestedUrl: probeStatus === "succeeded" ? approved : first,
      probeStatus,
    });
  },
);

it("falls back to the capability flag on servers that predate per-listener status", () => {
  const configured = "http://localhost:5173/dashboard";
  const result = mergeServers({
    scanner: [scannerServer({})],
    configuredUrls: [configured],
    configuredUrlProbing: false,
  });
  expect(result[0]?.requestedUrl).toBe(configured);
});

it.each(["failed", "not-probed"] as const)(
  "preserves the path and query of legacy settings without user information (%s)",
  (probeStatus) => {
    const result = mergeServers({
      scanner: [scannerServer({ probeStatus })],
      configuredUrls: ["https://test@localhost:5173/dashboard?mode=test#intro"],
      configuredUrlProbing: true,
    });
    expect(result[0]).toMatchObject({
      source: "configured",
      requestedUrl: "https://localhost:5173/dashboard?mode=test#intro",
    });
  },
);
