import { describe, expect, it } from "vite-plus/test";

import { selectsCloneSubdirectory } from "./cloneSubdirectory.ts";

describe("selectsCloneSubdirectory", () => {
  const platforms = ["linux", "darwin", "win32"] as const;
  it.each(platforms)("excludes checkout roots, traversal and Git metadata on %s", (platform) => {
    for (const name of [
      undefined,
      null,
      "",
      ".",
      ".//./",
      "/abs",
      "../app",
      "src\\..\\app",
      "src/.Git/config",
      ".git\\objects",
    ]) {
      expect(selectsCloneSubdirectory(name, platform)).toBe(false);
    }
    expect(selectsCloneSubdirectory("./apps/web", platform)).toBe(true);
    expect(selectsCloneSubdirectory("git~1-tools", platform)).toBe(true);
  });

  it.each(platforms)("applies the %s short-name policy to every component", (platform) => {
    for (const name of ["git~1", "apps/GiT~12/src", "nested\\GIT~1"]) {
      expect(selectsCloneSubdirectory(name, platform)).toBe(platform !== "win32");
    }
  });
});
