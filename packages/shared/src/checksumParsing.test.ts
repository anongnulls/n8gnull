import { describe, expect, it } from "vite-plus/test";

import { parseChecksums } from "./cliRelease.ts";

describe("parseChecksums", () => {
  const digest = "0123456789ABCDEF".repeat(4);

  it("reads SHA-256 text and binary entries and normalizes their digests", () => {
    const lines = [`${digest}  file name.tar.gz`, `${digest} *binary.tar.gz`];
    expect([...parseChecksums(lines.join("\r\n"))]).toEqual([
      ["file name.tar.gz", digest.toLowerCase()],
      ["binary.tar.gz", digest.toLowerCase()],
    ]);
  });

  it("requires a complete hexadecimal digest, whitespace and a filename", () => {
    const lines = [
      `${digest}file.tar.gz`,
      `${digest}*file.tar.gz`,
      `${digest.slice(1)} short`,
      `g${digest.slice(1)} invalid`,
      `${digest}   `,
      digest,
    ];
    expect(parseChecksums(lines.join("\n")).size).toBe(0);
  });
});
