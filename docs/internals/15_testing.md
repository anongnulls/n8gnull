# Testing

## Running checks

Set up the workspace using the [build instructions](../../README.md). From the repository
root, start with the check closest to the change.

| Command | Scope |
| --- | --- |
| `pnpm --dir apps/web exec vp test run --project unit src/lib/bootError.test.ts` | One web unit file. Substitute a path relative to `apps/web`. |
| `node scripts/run-ci-tests.ts` | Selected non-browser tests listed or discovered by the [runner](../../scripts/run-ci-tests.ts). |
| `pnpm --dir apps/web test` | Web unit and browser projects. The [browser project](../../apps/web/vite.config.ts) needs Playwright Chromium. |
| `pnpm lint` and `pnpm typecheck` | Lint and workspace type checks. |
| `pnpm test` | Workspace test scripts. |

A passing subset covers only the files it ran. For network or performance changes, check
the [privacy audit](../../PRIVACY_AUDIT.md) and [performance ledger](../../PERF_LEDGER.md)
for additional methods and limits.

## What to test

Start with a user-visible outcome or a persisted state transition. Reproduce the failure,
then verify the fix and the neighboring success path. Extend an existing test or table
when it already covers the relevant behavior.

- For orchestration, persistence, authentication, provider protocols and Git operations,
  exercise the failure boundary as well as success. Include recovery after interruption
  where it affects user data.
- Prefer unit tests for pure logic. Use browser tests when focus, workers, layout or actual
  component interactions matter. Exercise desktop-only windows and native integrations in
  the desktop host.
- Use disposable workspaces and synthetic provider data. Keep credentials, private paths,
  logs and raw conversations out of fixtures and reports. Describe reproducible steps and
  the expected and observed behavior. Follow the [security policy](../../SECURITY.md)
  for reporting security issues.

## Waiting for work

Side effects can run after a command commits. Await the specific persisted event or
`Deferred` that marks the milestone, take from a `Queue`, or call `drain` on the
[orchestration effect worker](../../apps/server/src/orchestration-v2/EffectWorker.ts).

- In `it.effect`, use `TestClock.adjust` to advance simulated time. Reserve `it.live` for
  fixtures that need a real clock, such as subprocesses.
- Assert on events and counts. A fixed sleep or a longer timeout can hide a race.
- For browser tests, use `expect.element` or `vi.waitFor` to observe the result. Avoid
  relying on a particular frame or a CSS transition.

## Web browser tests

Use `*.browser.test.tsx` or `*.browser.test.ts` with the shared
[render helper](../../apps/web/test/render.tsx). Acquire the screen with `await using` so
it unmounts even if an assertion fails. The following example assumes a title editor
with an `onSave` callback.

```tsx
it("saves on Enter", async () => {
  const onSave = vi.fn();
  await using screen = await render(<TitleEditor onSave={onSave} />, { router: "/threads/1" });
  await userEvent.type(screen.getByRole("textbox"), "Title{Enter}");
  expect(onSave).toHaveBeenCalledWith("Title");
});
```

- Set up dependencies needed by the first render before mounting. Acquire resources used
  only after mounting later, so they dispose before unmount.
- A helper that renders and then waits or clicks can use `AsyncDisposableStack` and call
  `move()` only on success. A failed wait still unmounts the screen.
- Give `rerender` a fresh element. The test router is enabled by default. Pass
  `router: false` only for tests that need to run without one.
- Reset shared mock state at the start of each test. Keep mock factories small, since
  spreading an entire module can pull diff workers and syntax highlighting into a test.
