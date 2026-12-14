# Providers

The [adapter](../../packages/provider-core/src/server/ProviderAdapter.ts) translates a provider's
protocol into session, turn and tool events. The server registers implementations in
[builtInDrivers.ts](../../apps/server/src/provider/builtInDrivers.ts). An installed driver
can have several configured instances with different accounts, settings and credentials.

## Identity and integration shape

- Use application IDs for durable state. Scope a native ID to its provider, session and thread.
  A child turn ending must leave its parent run open.
- Route requests by provider instance. Keep mutable catalogs, session state and credentials
  scoped to that instance. Check that the child process inherits only the intended credentials.
- Keep client definitions browser-safe. Use the provider host interfaces for server capabilities.
  The [Pi package](../../packages/provider-pi) illustrates the split between server and client code.

## Choose the integration shape

For tools that implement the Agent Client Protocol (ACP), start with the
[shared ACP adapter](../../packages/provider-acp). Handle optional protocol features through
capabilities. Keep agent-specific branches, private RPCs and readers for individual tools'
credentials or history out of the generic implementation. If an agent omits a capability,
test the degraded path with a small synthetic example.

For a separate native protocol, implement the `ProviderAdapterV2` interface. Keep
vendor-specific conversion inside the driver and declare its capabilities. Check the
permission and startup behavior below before exposing the new option in the client.

## Honest capabilities and permissions

- Advertise fork, rollback, steering and subagents only when supported. Test the fallback for
  missing features, including portable context handoff where available.
- Offer permission modes that the provider can enforce. Avoid simulating a mode with automatic
  approvals. Check the fallback to Supervised for stored modes the provider no longer offers.
  Preserve native approval and question option IDs and allow the user to decline.
- Offer plan mode only when the provider can produce proposed-plan cards.
- Set `startupPhase` from a protocol notification or an awaited request that has one meaning.
  Clear it as soon as the provider can be doing something else. For sessions serving multiple
  threads, use `startupPhaseThreadId` to identify the relevant thread. Keep phases that span
  session opening on the session record so turn start can publish them. Verify that first output
  clears the starting indicator and that stopping an open turn cannot show a new launch.
- Reject unsupported conversation rollback before touching the workspace.
  See [checkpoints](./01_architecture.md#turn-completion-and-checkpoints).

## Process, setup, and security boundaries

- Keep background health checks passive. Opening a session can start MCP servers, run hooks
  or trigger login. Reserve actions like these for explicit setup or a requested session.
- Before offering an update, verify that the installer owns the resolved executable or uses
  a self-updater that checks its installation. Leave ambiguous, pinned or read-only installs
  for manual maintenance.
- Keep uploads outside the project tree. Respect provider sandbox and approval rules.
- When enabling MCP tools, use the authenticated server for the correct thread. Test what
  happens when that server is unavailable.
- Check [network and data handling](../../PRIVACY_AUDIT.md) when adding any provider call.
  Use the [security policy](../../SECURITY.md) for reporting security issues.

## Model manifest

The server supplies the bundled [model manifest](../../apps/server/src/provider/model-manifest.json).
The [ModelManifest layer](../../apps/server/src/provider/ModelManifest.ts) returns that same
data for refresh requests. A background refresh does no work. A driver may still discover
models through the configured provider, which is a separate operation.

When editing the bundled data, update `updatedAt` and keep version compatibility policy in the
manifest. Use synthetic model names to exercise catalog and adapter behavior in tests.

## Cross-provider traps and testing

Exercise protocol handling through the adapter, orchestrator and persisted projections.
Use synthetic or sanitized fixtures. Exclude credentials, machine paths, raw conversations
and workspace contents. Add focused tests for failure paths that are hard to trigger on demand.

- Some providers advertise options only after a session opens or a model runs. Wait for the
  advertisement before applying settings and skip unavailable stored options.
- Treat `"Default"` as a request to clear model selection. Sending that literal as a model ID
  can cause an invalid-model error.
- Test cancellation before the provider registers the prompt. Where the protocol requires a
  turn-started signal, hold the cancellation until that signal arrives.
- Background tasks, subagents and continuations can outlive a turn. Route updates by subagent
  identity and track pending work so idle cleanup preserves active sessions.
- Check completion, Stop, provider error and process exit. Each terminal path needs to settle
  open tool calls, subagents and pending requests.
- Map quota and rate-limit failures to `usage_limit`, including the reset time when available.
- Exercise symlinked workspaces. Inconsistent canonicalization can break provider path checks.
