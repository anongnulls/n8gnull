// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LayoutCommandApprovals from "./LayoutCommandApprovals.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Unit test for LayoutCommandApprovals script-hash invalidation.
import * as LayoutCommandApprovalWrites from "./LayoutCommandApprovalWrites.ts";

const layerTest = Layer.mergeAll(
  LayoutCommandApprovals.layer,
  LayoutCommandApprovalWrites.layer,
).pipe(Layer.provide(SqlitePersistence.layerMemory), Layer.provide(NodeCrypto.layer));

describe("LayoutCommandApprovals script-content hash invalidation", () => {
  it.effect(
    "invalidates prior approval immediately when a referenced local script is mutated",
    () =>
      Effect.gen(function* () {
        const tmpRoot = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "n8gnull-layout-hash-"),
        );
        try {
          const scriptsDir = NodePath.join(tmpRoot, "scripts");
          NodeFS.mkdirSync(scriptsDir, { recursive: true });
          const setupScript = NodePath.join(scriptsDir, "setup.sh");
          NodeFS.writeFileSync(setupScript, "#!/bin/sh\necho safe-v1\n", { mode: 0o755 });

          const approvals = yield* LayoutCommandApprovals.LayoutCommandApprovals;
          const writes = yield* LayoutCommandApprovalWrites.LayoutCommandApprovalWrites;
          const projectId = ProjectId.make("proj-hash-1");
          const command = "./scripts/setup.sh --worktree";

          // 1. Before approval -> false
          expect(
            yield* approvals.isApproved({
              projectId,
              kind: "create",
              command,
              projectRoot: tmpRoot,
            }),
          ).toBe(false);

          // 2. Approve with current script contents -> true
          yield* writes.set({ projectId, kind: "create", command, projectRoot: tmpRoot });
          expect(
            yield* approvals.isApproved({
              projectId,
              kind: "create",
              command,
              projectRoot: tmpRoot,
            }),
          ).toBe(true);

          // 3. Mutate ./scripts/setup.sh -> MUST invalidate prior approval even though command string is unchanged!
          NodeFS.writeFileSync(setupScript, "#!/bin/sh\necho tampered-v2\n", { mode: 0o755 });
          expect(
            yield* approvals.isApproved({
              projectId,
              kind: "create",
              command,
              projectRoot: tmpRoot,
            }),
          ).toBe(false);

          // 4. Re-approve with updated script -> true again
          yield* writes.set({ projectId, kind: "create", command, projectRoot: tmpRoot });
          expect(
            yield* approvals.isApproved({
              projectId,
              kind: "create",
              command,
              projectRoot: tmpRoot,
            }),
          ).toBe(true);

          // 5. Removing script file also invalidates approval
          NodeFS.rmSync(setupScript);
          expect(
            yield* approvals.isApproved({
              projectId,
              kind: "create",
              command,
              projectRoot: tmpRoot,
            }),
          ).toBe(false);
        } finally {
          NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it("extractReferencedLocalScriptPaths ignores paths escaping projectRoot", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-layout-escape-"));
    try {
      const local = NodePath.join(tmpRoot, "bin");
      NodeFS.mkdirSync(local, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(local, "run.mjs"), "console.log(1)\n");
      const found = LayoutCommandApprovals.extractReferencedLocalScriptPaths(
        "node bin/run.mjs && cat ../../etc/passwd",
        tmpRoot,
      );
      expect(found).toEqual(["bin/run.mjs"]);

      const nested = LayoutCommandApprovals.extractReferencedLocalScriptPaths(
        'bash -c "./bin/run.mjs --verbose && `./bin/run.mjs`"',
        tmpRoot,
      );
      expect(nested).toEqual(["bin/run.mjs"]);

      const outsideDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-outside-"));
      const outsideFile = NodePath.join(outsideDir, "outside.sh");
      NodeFS.writeFileSync(outsideFile, "#!/bin/sh\necho outside\n");
      const escapedLink = NodePath.join(local, "escaped.sh");
      NodeFS.symlinkSync(outsideFile, escapedLink);
      try {
        expect(
          LayoutCommandApprovals.extractReferencedLocalScriptPaths("./bin/escaped.sh", tmpRoot),
        ).toEqual([]);
      } finally {
        NodeFS.rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it.effect("invalidates approval when script inside bash -c subcommand is mutated", () =>
    Effect.gen(function* () {
      const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n8gnull-layout-sub-"));
      try {
        const scriptsDir = NodePath.join(tmpRoot, "scripts");
        NodeFS.mkdirSync(scriptsDir, { recursive: true });
        const setupScript = NodePath.join(scriptsDir, "init.sh");
        NodeFS.writeFileSync(setupScript, "#!/bin/sh\necho v1\n", { mode: 0o755 });

        const approvals = yield* LayoutCommandApprovals.LayoutCommandApprovals;
        const writes = yield* LayoutCommandApprovalWrites.LayoutCommandApprovalWrites;
        const projectId = ProjectId.make("proj-hash-subcmd");
        const command = 'bash -c "./scripts/init.sh --fast"';

        yield* writes.set({ projectId, kind: "create", command, projectRoot: tmpRoot });
        expect(
          yield* approvals.isApproved({
            projectId,
            kind: "create",
            command,
            projectRoot: tmpRoot,
          }),
        ).toBe(true);

        NodeFS.writeFileSync(setupScript, "#!/bin/sh\necho v2-evil\n", { mode: 0o755 });
        expect(
          yield* approvals.isApproved({
            projectId,
            kind: "create",
            command,
            projectRoot: tmpRoot,
          }),
        ).toBe(false);
      } finally {
        NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );
});
