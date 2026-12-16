import { describe, expect, it } from "vite-plus/test";

import { trimEndChars, truncate } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });
});

describe("trimEndChars", () => {
  it("only trims a trailing run of selected characters", () => {
    const path = "/one" + "/".repeat(100_000) + "/two";
    expect(trimEndChars(path + "/\\/", "/\\")).toBe(path);
    expect(trimEndChars("////", "/")).toBe("");
    expect(trimEndChars("ok", "")).toBe("ok");
  });
});
