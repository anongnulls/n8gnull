import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("orchestration instructions", () => {
  it("uses the registered local tools and keeps user requests separate", () => {
    const prompt = "Check the workspace.";
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const first = t3AcpPromptWithInstructions({ prompt, state });
    assert.isTrue(first.startsWith("<local_instructions>\n## Workspace interaction mode"));
    assert.isTrue(
      first.endsWith(`</local_instructions>\n\n<user_request>\n${prompt}\n</user_request>`),
    );
    assert.include(first, "## Workspace orchestration");
    assert.equal(t3AcpPromptWithInstructions({ prompt: "/help", state }), "/help");
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
      "select:mcp__0-local__device_list,mcp__0-local__device_open,mcp__0-local__device_screenshot,mcp__0-local__device_close",
    );
  });

  it("omits disabled device instructions even when hasDeviceTools is passed", () => {
    assert.notInclude(
      t3OrchestrationSystemPrompt(true, true) ?? "",
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(t3OrchestrationSystemPrompt(true, false) ?? "", "## Workspace devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.notInclude(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Workspace devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.equal(laterRun(false), "Check the login screen.");
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("omits disabled tools in ACP instructions and keeps deferred proxy guidance", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.notInclude(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(withDevices, "html_preview");
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Workspace devices",
    );
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(withProxy, "html_preview");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
