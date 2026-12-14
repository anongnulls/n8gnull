import { assert, it } from "@effect/vitest";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@t3tools/shared/managedPolicyFile";

import { macosProfile, windowsAdml, windowsAdmx } from "./policyTemplates.ts";

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  const admx = windowsAdmx();
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\n8gnull\\${key}"`);
  }
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }
});

it("keeps the policy template and its localized resources in the same namespace", () => {
  const admx = windowsAdmx();
  const adml = windowsAdml();
  assert.include(adml, T3_PROJECT_FILE_NAME);
  assert.include(admx, 'prefix="n8gnull" namespace="dev.n8gnull.app.Policies"');
  for (const [, id] of admx.matchAll(/\$\(string\.([^)]+)\)/g)) {
    assert.include(adml, `<string id="${id}">`);
  }
  assert.include(adml, "n8gnull policy check");
});

it("installs the macOS policy under the desktop preference domain", () => {
  const result = macosProfile(
    { schemaVersion: 1, organization: "Example Corp" },
    {
      profile: "11111111-1111-4111-8111-111111111111",
      payload: "22222222-2222-4222-8222-222222222222",
    },
  );
  if (result._tag === "Invalid") return assert.fail(result.reason);
  assert.include(result.profile, "<string>dev.n8gnull.app</string>");
  assert.include(result.profile, "<string>dev.n8gnull.app.policy</string>");
});
