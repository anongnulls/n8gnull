import { describe, expect, it } from "vite-plus/test";

import { networkHost, toolInputHosts } from "./networkDestinations";

describe("network destinations", () => {
  it("shows only recognizable hosts and discards URL details", () => {
    expect(networkHost("https://docs.example.org:443/search?q=a#result")).toBe("docs.example.org");
    expect(networkHost("ws://[::1]:9090")).toBe("[::1]");
    expect(networkHost("docs.example.org:443", true)).toBe("docs.example.org");
    expect(networkHost("file:///example", true)).toBeNull();
    expect(networkHost("invalid destination", true)).toBeNull();
    expect(networkHost("http://[xyz", true)).toBeNull();
    expect(networkHost("/relative/path", true)).toBeNull();
  });

  it("lists unique hosts only from explicit URL fields", () => {
    expect(
      toolInputHosts({
        url: "https://example.org/one",
        urls: ["https://example.org/two", "https://other.example.org", null],
        comment: "https://unrelated.example.org",
        endpoint: "/relative",
      }),
    ).toEqual(["example.org", "other.example.org"]);
    expect(toolInputHosts("https://example.org")).toEqual([]);
  });
});
