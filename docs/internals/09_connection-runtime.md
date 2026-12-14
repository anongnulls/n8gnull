# Connection runtime

The web and desktop clients share connection management in `packages/client-runtime`. A platform
supplies storage, credentials, network status and lifecycle events. Views subscribe to the
resulting state. See [remote environments](./05_remote.md) for routes and peer links.

## What happens to a saved environment

The [registry](../../packages/client-runtime/src/connection/registry.ts) groups saved routes by
environment ID and manages each environment independently. A platform can also supply its own
registration, such as the desktop app's local server.

| Event                              | Effect on the client                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------- |
| The connection drops               | The registry keeps the environment and cached data while the supervisor handles recovery. |
| You switch off a saved environment | The client disconnects and remembers that the environment is off.                         |
| You pair again at the same address | The registry replaces the route and updates credential observers.                         |
| You remove the last saved route    | The client forgets the saved environment and clears its local connection state.           |

Forgetting an environment is a local action. To revoke access on the server, manage that
environment's [sessions](./04_environment-auth.md). The
[registry tests](../../packages/client-runtime/src/connection/registry.test.ts) cover removal,
switching off, re-pairing, SSH cleanup and moving active streams between supervisors.

## One transport retry owner

The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) coordinates connection
attempts. Route resolution and session opening each make a single attempt at a time. Transient
failures use capped exponential backoff with jitter. A stable connection resets the delay.
An explicit retry can interrupt the wait.

When the device reports that it is offline, a remote connection can wait for a network change.
The primary local environment can still be available. A blocked sign-in needs credentials or
another explicit action. Platform activation and network changes can trigger a liveness probe
on an existing session. A successful probe lets the client keep the socket.

The [supervisor tests](../../packages/client-runtime/src/connection/supervisor.test.ts) cover
offline signals, explicit retry, changed credentials, SSH preparation and application activation.

## HTTP authorization and socket lifetime

A socket authenticates at upgrade. Individual HTTP requests obtain current credentials from
the [authorization service](../../packages/client-runtime/src/authorization/service.ts).
An HTTP renewal failure belongs to that request. Check the socket's own health before replacing
it. Paired sessions eligible for DPoP renewal can update their tokens in place.

## Transport health and data freshness

An open socket is only the first step. The RPC session waits for server configuration. Shell
and thread subscriptions then track their own synchronization. If one view stops updating
while other operations work, check the affected subscription and its replay cursor. Cached
data can remain visible offline.

**Shell snapshots are partial.** The server can omit idle subagents and older settled threads.
Thread-family, shelf and search requests can load omitted rows. Before deleting data or cleaning
up a worktree, confirm the thread's status with the server. An absent row alone is inconclusive.

A shell delta advances the replay cursor. To add a child, the client needs the rows connecting
it to a listed ancestor. When the stream cannot establish that the client has that chain, it
sends a fresh snapshot. Each row keeps its own event sequence.

## Machines that are often offline

The [environment descriptor](../../packages/contracts/src/environment.ts) can include
`alwaysOn: false`, for example on a laptop. The client can read this value from cached server
configuration. An absent value defaults to always on.

[Shell aggregation](../../packages/client-runtime/src/state/steadyShells.ts) can proceed while
an intermittently available machine is still connecting. The
[presentation rules](../../packages/client-runtime/src/state/presentation.ts) distinguish this
case from blocked sign-in, a version mismatch or a device that is itself offline.

## Subscriptions, caching and mutations

[Thread detail](../../packages/client-runtime/src/state/threads.ts) shares a live stream across
mounted views. When the last view unmounts, a short-lived cache can retain thread state and its
replay cursor for back navigation. Commit both together after applying an update. Cancellation
must leave the cursor at the last applied change, and an old connection must leave newer data
intact.

Durable subscriptions follow replacement sessions. Mutations need their own retry and
idempotency rules. If a connection drops during a write, check the operation's outcome on the
server before submitting it again. For reporting instructions, see
[SECURITY.md](../../SECURITY.md).
