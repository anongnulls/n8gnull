import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveCloudPublicConfig,
  resolveRelayClerkTokenOptions,
  resolveRelayTracingConfig,
} from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("disables cloud relay and relay telemetry unconditionally under zero-egress policy", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "relay");
    vi.stubEnv("VITE_N8GNULL_RELAY_URL", "https://relay.example.test");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://traces.example.test/v1/traces");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "token");
    vi.stubGlobal("window", { location: new URL("https://example.com") });

    expect(hasCloudPublicConfig()).toBe(false);
    expect(() => resolveRelayClerkTokenOptions()).toThrow(
      "N8GNULL_CLERK_JWT_TEMPLATE is not configured.",
    );
    expect(relayTelemetryEnabled()).toBe(false);
    expect(resolveRelayTracingConfig()).toBeNull();
    expect(resolveCloudPublicConfig()).toEqual({
      clerkPublishableKey: null,
      clerkJwtTemplate: null,
      relayUrl: null,
      relayTracing: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });
});
