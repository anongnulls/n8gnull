import { expect, it, vi } from "vite-plus/test";

import { injectHtmlRenderBootstrap } from "./htmlRender.ts";
import { EVENT_CODE_SHORTCUT_KEYS } from "./keybindings.ts";

vi.mock("./keybindings.ts", () => ({
  EVENT_CODE_SHORTCUT_KEYS: { Fixture: '</ScRiPt><!--"\\\u2028\u2029' },
}));

it("keeps the shortcut table inside the inline script and preserves its values", () => {
  const page = injectHtmlRenderBootstrap("<p>Preview</p>");
  expect(page.match(/<\/script>/gi)).toHaveLength(1);
  const table = page.match(/\{"Fixture":[^}]+\}/)?.[0];
  expect(table).toBeDefined();
  expect(table).not.toMatch(/[<\u2028\u2029]/);
  expect(JSON.parse(table!)).toEqual(EVENT_CODE_SHORTCUT_KEYS);
});
