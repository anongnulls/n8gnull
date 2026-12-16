import { describe, expect, it } from "@effect/vitest";
import { mcpToolPresentation, parseQualifiedMcpToolName } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it("splits qualified names just once and rejects incomplete or multiline names", () => {
    expect(parseQualifiedMcpToolName("MCP__mail__read__latest")).toEqual({
      server: "mail",
      tool: "read__latest",
    });
    expect(parseQualifiedMcpToolName("mcp__mail__")).toBeUndefined();
    expect(
      parseQualifiedMcpToolName("mcp__mail__" + "a__a".repeat(20_000) + "\nx"),
    ).toBeUndefined();
  });

  it.each(["javascript:alert(1)"])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });
});
