import { describe, expect, it } from "vite-plus/test";

import { m, mFallback, msg, n, ordinal, part, plural, select, useGT } from "./index.js";

describe("@t3tools/gt-noop", () => {
  it("handles tagged templates, string forms, and curried option forms", () => {
    expect(msg("Hello")).toBe("Hello");
    expect(msg`Hello ${"world"}`).toBe("Hello world");
    expect(msg({ context: "nav" })`Privacy & Security`).toBe("Privacy & Security");
    expect(part`Count: ${3}`).toBe("Count: 3");

    const gt = useGT();
    expect(gt`Settings`).toBe("Settings");
    expect(gt({ context: "sidebar" })`Issues`).toBe("Issues");
  });

  it("handles plural, ordinal, select, and n sentinel formatting", () => {
    expect(plural({ count: 1 }, { one: part`${n} item`, other: part`${n} items` })).toBe("1 item");
    expect(plural({ count: 5 }, { one: part`${n} item`, other: part`${n} items` })).toBe(
      "5 items",
    );
    expect(ordinal(1, { one: part`${n}st`, two: part`${n}nd`, other: part`${n}th` })).toBe("1st");
    expect(ordinal(2, { one: part`${n}st`, two: part`${n}nd`, other: part`${n}th` })).toBe("2nd");
    expect(select("dark", { dark: "Urushi", light: "Washi", other: "Default" })).toBe("Urushi");
  });

  it("passes through undefined cleanly in m and mFallback", () => {
    expect(m("Hello")).toBe("Hello");
    expect(mFallback(undefined)).toBeUndefined();
  });
});
