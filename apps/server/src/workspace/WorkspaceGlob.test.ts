import { describe, expect, it } from "vite-plus/test";

import { parseGlobQuery } from "./WorkspaceGlob.ts";

describe("parseGlobQuery", () => {
  it("combines case-insensitive extensions and leaves fuzzy words in order", () => {
    const query = parseGlobQuery("Report   *.TS new *.tsx");
    expect(query.fuzzy).toBe("report new");
    expect(["app.ts", "src/APP.TSX", "app.ts.bak", "tsx"].filter(query.matches)).toEqual([
      "app.ts",
      "src/APP.TSX",
    ]);
  });

  it("applies extension, folder, substring and glob exclusions together", () => {
    const query = parseGlobQuery("!*.log !/build/ !draft !**/test?.ts !ab");
    expect(query.fuzzy).toBe("!ab");
    expect(
      [
        "app.LOG",
        "src/BUILD/app.ts",
        "drafted.ts",
        "test1.ts",
        "src/test2.ts",
        "rebuild/app.ts",
      ].filter(query.matches),
    ).toEqual(["rebuild/app.ts"]);
  });

  it("matches nested brace alternatives and zero or more folders at **/ boundaries", () => {
    const query = parseGlobQuery("**/{main,{app,index}}.{ts,tsx}");
    expect(
      ["app.ts", "src/main.tsx", "a/b/index.ts", "src/domain.ts", "index.js"].filter(query.matches),
    ).toEqual(["app.ts", "src/main.tsx", "a/b/index.ts"]);
    const underSource = parseGlobQuery("src/**/app.ts");
    expect(["app.ts", "src/app.ts", "src/ui/app.ts"].filter(underSource.matches)).toEqual([
      "src/app.ts",
      "src/ui/app.ts",
    ]);
  });

  it("expands eight nested brace levels and treats the ninth as literal text", () => {
    const nested = (depth: number) => parseGlobQuery("{".repeat(depth) + "a,b" + "}".repeat(depth));
    const paths = ["a", "b", "{a,b}"];
    expect(paths.filter(nested(8).matches)).toEqual(["a", "b"]);
    expect(paths.filter(nested(9).matches)).toEqual(["{a,b}"]);
  });
});
