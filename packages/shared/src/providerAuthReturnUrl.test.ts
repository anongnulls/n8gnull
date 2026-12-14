import { describe, expect, it } from "vite-plus/test";
import { providerAuthReturnUrl } from "./providerAuthReturnUrl.ts";

describe("provider auth return destinations", () => {
  it.each(["n8gnull"])("returns to %s Welcome and the selected settings instance", (scheme) => {
    expect(providerAuthReturnUrl(`${scheme}://app/welcome?code=secret#agents:machine-id`)).toBe(
      `${scheme}://app/welcome#agents:machine-id`,
    );
    expect(
      providerAuthReturnUrl(`${scheme}://app/settings/providers?instanceId=work&code=secret`),
    ).toBe(`${scheme}://app/settings/providers?instanceId=work`);
  });
  it.each([
    "t3code://app/welcome",
    "n8gnull://attacker/welcome",
    "n8gnull://app/welcome/../evil",
    "https://attacker.example/welcome",
  ])("rejects %s", (url) => expect(providerAuthReturnUrl(url)).toBeUndefined());
});
