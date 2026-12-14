import { describe, expect, it } from "vite-plus/test";

import { renderStatusPage } from "./statusPage.ts";

describe("startup status", () => {
  it("uses a visible progress mark and local styles while waiting for the server or web build", () => {
    const startup = {
      state: "starting",
      heading: "Starting…",
      description: "Loading <files> & settings.",
    } as const;

    for (const [page, delay] of [
      [startup, 1],
      [{ ...startup, refreshSeconds: 2 }, 2],
    ] as const) {
      const html = renderStatusPage(page);
      expect(html).toContain(`http-equiv="refresh" content="${delay}"`);
      expect(html).toContain('class="status">◌</div>');
      expect(html).toContain("Loading &lt;files&gt; &amp; settings.");
      expect(html).toContain("system-ui");
      expect(html).toContain("prefers-color-scheme: dark");
      expect(html).toContain("::selection");
      expect(html).not.toMatch(/<script|<a |<link |@import|url\(/i);
    }
  });
});
