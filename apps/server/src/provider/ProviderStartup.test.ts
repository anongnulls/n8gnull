import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const loaded = vi.hoisted((): string[] => []);

vi.mock("effect-codex-app-server/client", async (importOriginal) => {
  loaded.push("codex");
  return await importOriginal();
});

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  loaded.push("claude");
  return { resolveSettings: () => Promise.resolve({ effective: {} }) };
});

it.effect("loads provider protocols on first use and retains the turn policy on reuse", () =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => import("../server.ts"));
    assert.isFunction(server.layerBackend);
    assert.deepEqual(loaded, []);

    const { buildCodexTurnStartParams } = yield* Effect.promise(
      () => import("../orchestration-v2/Adapters/CodexAdapterV2.ts"),
    );
    for (const text of ["first turn", "next turn"]) {
      const turn = yield* buildCodexTurnStartParams({
        nativeThreadId: "existing-thread",
        codexInput: [{ type: "text", text }],
        runtimePolicy: { runtimeMode: "approval-required", interactionMode: "default", cwd: null },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      });
      assert.strictEqual(turn.threadId, "existing-thread");
      assert.strictEqual(turn.approvalPolicy, "untrusted");
      assert.strictEqual(turn.sandboxPolicy?.type, "readOnly");
    }
    assert.deepEqual(loaded, ["codex"]);

    const { resolveClaudeModelSettingsKey } = yield* Effect.promise(
      () => import("./ClaudeCodeModelRoutes.ts"),
    );
    assert.isString(yield* resolveClaudeModelSettingsKey([], null));
    assert.deepEqual(loaded, ["codex", "claude"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
