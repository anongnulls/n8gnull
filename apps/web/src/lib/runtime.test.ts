import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
// Load the runtime's module graph once at collection, outside the per-test timeout;
// each case re-evaluates it from that cache after vi.resetModules().
import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const answers = (...values: Array<boolean | null>) => {
  let call = 0;
  return () => values[Math.min(call++, values.length - 1)] ?? null;
};

describe("web runtime relay telemetry policy", () => {
  it.each([
    {
      surface: "desktop opt-out",
      desktopBridge: { getRelayTelemetryEnabled: () => false },
    },
    {
      surface: "desktop enabled",
      desktopBridge: { getRelayTelemetryEnabled: () => true },
    },
    {
      surface: "desktop opt-out found in the login shell",
      desktopBridge: { getRelayTelemetryEnabled: answers(null, false, true) },
    },
    {
      surface: "browser before its server has answered",
      desktopBridge: undefined,
    },
    {
      surface: "browser whose server opted out",
      desktopBridge: undefined,
      server: false,
    },
    {
      surface: "browser whose server requested telemetry",
      desktopBridge: undefined,
      server: true,
    },
  ])("keeps spans local for $surface", async (surface) => {
    const { desktopBridge } = surface;
    vi.resetModules();
    const enabled = "server" in surface && surface.server === true;
    vi.stubEnv("N8GNULL_TELEMETRY_ENABLED", String(enabled));
    vi.stubEnv("N8GNULL_OTEL_SDK_DISABLED", String(!enabled));
    vi.stubEnv("OTEL_SDK_DISABLED", String(!enabled));
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.example.test");
    vi.stubGlobal("window", {
      desktopBridge,
      location: "location" in surface ? surface.location : undefined,
    });
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchFn);
    // Re-import after setting policy to include module initialization in the observation.
    const { runtime: freshRuntime } = await import("./runtime");
    const { hasDelegate, setDelegate } = await import("../observability/clientTracer");
    if ("server" in surface) {
      (await import("../cloud/publicConfig")).setServerRelayTelemetry(surface.server);
    }
    const userSpans: Array<string> = [];
    const localTracer = Tracer.make({
      span(options) {
        userSpans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });

    try {
      setDelegate(localTracer);
      expect(hasDelegate()).toBe(false);
      expect(
        await freshRuntime.runPromise(
          Effect.succeed("relay operation completed").pipe(
            Effect.withSpan("relay.first-operation"),
            withRelayClientTracing,
          ),
        ),
      ).toBe("relay operation completed");

      await freshRuntime.runPromise(Effect.void.pipe(Effect.withSpan("implicit.work")));
      expect(userSpans).toEqual([]);

      // An explicitly scoped local tracer must still observe work without an exporter.
      await freshRuntime.runPromise(
        Effect.void.pipe(Effect.withSpan("user.work"), Effect.withTracer(localTracer)),
      );
      expect(userSpans).toEqual(["user.work"]);
    } finally {
      setDelegate(null);
      // Include any attempts made during layer shutdown.
      await freshRuntime.dispose();
    }

    expect(fetchFn).not.toHaveBeenCalled();
  });
});
