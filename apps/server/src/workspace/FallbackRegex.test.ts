import { expect, it } from "vite-plus/test";

import { escapeRegExp, FallbackRegex } from "./FallbackRegex.ts";

it("escapes literal regex punctuation including slashes and brackets", async () => {
  const literal = "\\^$.*+?()[]{}|/";
  const worker = FallbackRegex.create(escapeRegExp(literal), true, false);
  if (!worker) throw new Error("Regex worker unavailable");
  try {
    expect(await worker.match("prefix " + literal + " end", Number.POSITIVE_INFINITY)).toEqual({
      offsets: new Uint32Array([0, 7, 7 + literal.length]),
    });
  } finally {
    worker.close();
  }
});

it("checks both whole-word edges, including Unicode letters, marks and numbers", async () => {
  const worker = FallbackRegex.create("cat|cats", false, true);
  if (!worker) throw new Error("Regex worker unavailable");
  try {
    const lines = ["CAT cats", "cat_ _cat 2cat cat9", "éCat cat中 cat\u0301 𝟘cat", "(Cat)"];
    expect(await worker.match(lines.join("\r\n"), Number.POSITIVE_INFINITY)).toEqual({
      offsets: new Uint32Array([0, 0, 3, 0, 4, 8, 3, 1, 4]),
    });
  } finally {
    worker.close();
  }
});
