import { describe, expect, it } from "vite-plus/test";
import { renderErrorPage } from "../auth/mcpOAuthHtml.ts";
import { codexAuthCallbackPage } from "./CodexAuthCallbackPage.ts";

function extractCssHexTokens(html: string): string[] {
  const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(html);
  const css = styleMatch?.[1] ?? "";
  return css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
}

function isMonochromeHex(hex: string): boolean {
  const digits = hex.slice(1).toLowerCase();
  if (digits.length === 3 || digits.length === 4) {
    return digits[0] === digits[1] && digits[1] === digits[2];
  }
  if (digits.length === 6 || digits.length === 8) {
    return digits.slice(0, 2) === digits.slice(2, 4) && digits.slice(2, 4) === digits.slice(4, 6);
  }
  return false;
}

describe("codexAuthCallbackPage", () => {
  it("renders pure monochrome CSS with 0px borders, zero shadows, and zero upstream brand leaks", () => {
    for (const success of [true, false]) {
      const html = codexAuthCallbackPage(success, "http://127.0.0.1:3773/", "nonce-123");
      expect(html).not.toMatch(/T3<\/strong>\s*Code/i);
      expect(html).not.toMatch(/T3\s*Code/i);
      expect(html).not.toMatch(/border\s*:\s*[1-9]\d*px/i);
      expect(html).not.toMatch(/box-shadow\s*:\s*(?!none\b)/i);

      const hexTokens = extractCssHexTokens(html);
      expect(hexTokens.length).toBeGreaterThan(0);
      for (const hex of hexTokens) {
        expect(isMonochromeHex(hex), `non-monochrome hex color ${hex}`).toBe(true);
      }
    }
  });
});

describe("standalone sign-in pages", () => {
  const destination = "http://127.0.0.1:3773/settings/providers";

  it("uses the system appearance and neutral controls on success and failure", () => {
    for (const html of [
      codexAuthCallbackPage(true, destination, "sample"),
      codexAuthCallbackPage(false, destination, "sample"),
      renderErrorPage("Sign-in expired."),
    ]) {
      expect(html).toContain("prefers-color-scheme: dark");
      expect(html).toContain("::selection");
      expect(html).toContain("#000000");
      expect(html).toContain("#ffffff");
      expect(html).not.toMatch(/\bbrand\b|n8gnull|outline\s*:\s*[1-9]/i);
    }
  });

  it("keeps the approved return link and only redirects after success", () => {
    for (const success of [true, false]) {
      const html = codexAuthCallbackPage(success, destination, "sample");
      expect(html).toContain(`href="${destination}"`);
      expect(html).toContain('<script nonce="sample">history.replaceState');
      expect(html.includes(`content="1;url=${destination}"`)).toBe(success);
    }
  });

  it("renders a script-free local error with escaped text", () => {
    const html = renderErrorPage('App "Notes & Files" is unavailable.');
    expect(html).toContain("App &quot;Notes &amp; Files&quot; is unavailable.");
    expect(html).not.toMatch(/<script|http-equiv="refresh"|<a /);
  });
});
