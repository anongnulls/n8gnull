# Scripts

Use the repository's [package scripts](../../package.json) from the root after following
the [setup guide](../../README.md). The table maps common commands to their entry points.

| Command | Implementation | Purpose |
| --- | --- | --- |
| `pnpm dev` | [development runner](../../scripts/dev-runner.ts) | Start the development services. |
| `node scripts/run-ci-tests.ts` | [test runner](../../scripts/run-ci-tests.ts) | Run a selected set of non-browser tests. |
| `pnpm audit:privacy` | [privacy audit](../../scripts/audit-privacy.ts) | Check the source tree against the audit rules. |
| `pnpm test:egress` | [egress check](../../scripts/test-egress.ts) | Exercise the paths described in the [privacy audit](../../PRIVACY_AUDIT.md). |
| `pnpm bench:perf` | [benchmark](../../scripts/bench-perf.ts) | Collect samples for the [performance ledger](../../PERF_LEDGER.md). |
| `pnpm dist:desktop:artifact` | [macOS packager](../../scripts/package-macos-release.mjs) | Stage the local macOS `.app` bundle under `release/n8gnull.app`. |

Check the build prerequisites before packaging. A successful package build alone says
nothing about startup behavior on the target platform. See [testing](./15_testing.md)
for test selection and [performance regression checks](./16_performance-regressions.md)
for measurement guidance.

## Writing an Effect command

[dev-runner.ts](../../scripts/dev-runner.ts) shows how to parse options, compose services
and clean up processes on shutdown. For new commands that use Effect, follow the
[service conventions](./02_effect-services.md).

- Build a CLI with `Command.make`, `Flag` and `Argument`. Use schemas to validate inputs
  before starting work.
- Get filesystem, path and child process services from a platform layer. Keep failures
  typed, and scope temporary directories and child processes so interruption runs
  finalizers.
- Keep command logic importable for tests. Guard execution with `import.meta.main` so
  importing the module cannot start the CLI.

```ts
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
```
