import { describe, expect, it } from "vite-plus/test";

import { QrCode } from "./qrCode.ts";

describe("QR module coordinates", () => {
  it("preserves the pattern of a known symbol", () => {
    const qr = QrCode.encodeText("HELLO WORLD", QrCode.Ecc.MEDIUM);
    expect(qr.size).toBe(21);
    expect(Array.from({ length: qr.size }, (_, x) => Number(qr.getModule(x, 0))).join("")).toBe(
      "111111101100001111111",
    );
  });

  it("treats non-integer coordinates as out of bounds without coercing keys", () => {
    const qr = QrCode.encodeText("HELLO WORLD", QrCode.Ecc.MEDIUM);
    for (const index of [0.5, NaN, -1, qr.size, "0", "__proto__"]) {
      expect(qr.getModule(index as number, 0)).toBe(false);
      expect(qr.getModule(0, index as number)).toBe(false);
    }
  });

  it("rejects malformed grid dimensions before drawing", () => {
    for (const version of [1.5, NaN, "1"]) {
      expect(() => new QrCode(version as number, QrCode.Ecc.LOW, Array(19).fill(0), 0)).toThrow(
        RangeError,
      );
      expect(() => QrCode.encodeSegments([], QrCode.Ecc.LOW, version as number)).toThrow(
        RangeError,
      );
    }
  });
});
