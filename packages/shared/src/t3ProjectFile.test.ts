import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { buildT3ProjectFileJsonSchema, T3ProjectFileFromJson } from "./t3ProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(T3ProjectFileFromJson);

describe("T3ProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("buildT3ProjectFileJsonSchema", () => {
  it("identifies the repository file without recommending an empty schema URL", () => {
    const schema = buildT3ProjectFileJsonSchema();

    expect(schema.title).toBe("Project configuration");
    expect(schema.description).toContain(T3_PROJECT_FILE_NAME);
    expect(schema).not.toHaveProperty("$id", "");
    expect(schema).toMatchObject({
      properties: {
        $schema: { description: expect.stringMatching(/editor/i) },
      },
    });
  });
});
