# Environment authentication

Each environment issues and revokes its own sessions. A client pairs with the environment that
owns the work, even if it reaches that environment over an SSH tunnel. The permissions granted
there determine what the client can do. For reporting instructions, see
[SECURITY.md](../../SECURITY.md).

## Discovery before pairing

The discovery endpoint returns the persistent environment ID, a short label derived from that
ID, the server and protocol versions, the database migration number when available, and the
flags needed to pair and resume a workspace. Clients use the ID to check that an address
still points to the selected environment. Anyone able to reach the endpoint can read this
information. The response omits the computer name, custom display name, operating system,
hardware and installation paths. An authenticated workspace receives the full environment
description.

## Scoped sessions and delegation

- **Pairing.** The server intersects the requested permissions with the pairing grant. An exchange
  with no usable permissions fails. Labels help distinguish devices in the access list. The
  server uses the grant itself for authorization. Treat the pairing code and any link containing
  it as private.
- **Delegation.** Issuing access requires `access:write` and the permissions being delegated.
  Choose the smallest grant that covers the task. Operating a terminal or directing an agent
  with full access can run commands as the server's OS user.
- **Proof of possession.** The server accepts several kinds of session credentials. With DPoP
  (Demonstrating Proof of Possession), the client proves possession of a key bound to its token.
  Eligible paired devices can renew in place. The
  [session tests](../../apps/server/src/auth/EnvironmentAuth.test.ts) cover renewal, proof
  validation and revocation.
- **WebSockets.** An authenticated HTTP request can obtain a short-lived ticket for a socket
  upgrade. Once connected, the server checks each RPC against the session's permissions.
  See [RPC authorization](../../apps/server/src/auth/RpcAuthorization.ts) and its
  [permission tests](../../apps/server/src/auth/RpcAuthorization.test.ts).

Some operations require more than the ordinary permission for that RPC. For example, referring
to a secret that the server must retrieve requires `providers:manage`. Saving a project script
requires both `settings:write` and `orchestration:operate`, because the server can run it when
preparing or settling a worktree. Observing terminal output and sending commands to a shell
also have separate permissions.

The [development session helper](../../apps/server/src/auth/ReusableDevAuth.ts) supports a
reusable credential in web development mode when both the development URL and the credential
are configured. Desktop pairing has a separate bootstrap path. Keep development credentials
out of shared configuration and reports.

## MCP clients and peer links

An outside client can request access to the Model Context Protocol endpoint through
[OAuth with PKCE](../../apps/server/src/auth/McpOAuth.ts). Approval grants read-only access or
limits the maximum runtime mode for that client. An MCP session has a distinct audience.
[Tool access rules](../../apps/server/src/mcp/McpToolAccess.ts) and individual handlers enforce
what a client may do, including which operations require a thread. A tool list alone gives an
incomplete picture of those permissions.

[Peer links](./05_remote.md#peer-links) are disabled. The server refuses link registrations,
pairing codes for links, and previously issued link sessions. It can remove stored credentials
locally without contacting another server.

The [guest sharing service](../../apps/server/src/guest/GuestShareService.ts) has no configured
sharing hostname in this build. Use client pairing to connect another device. A guest share
would cover a particular thread and would give the reader no general session.

## Commands that run on the server

### Worktree layout

Repository layout commands are off by default. For a trusted project, review the setting in
[Privacy & Security](../../apps/web/src/components/settings/PrivacySecuritySettings.tsx) and the
exact commands in the project's **Worktree layout** settings. Enabling the preference and
approving a command are separate steps. Changing the command text requires fresh approval.

[TaskFolders](../../apps/server/src/workspace/TaskFolders.ts) checks managed policy, who requested
the work and the approval for that project and command. An agent requesting its own worktree
below Full access cannot run the project's layout commands or setup script. A queued command
must still meet those checks when its turn arrives.

### Pull request hooks

Creating a pull request through the MCP tool can push a branch. Below Full access, the handler
can ask for permission to run the repository's push hooks. The request covers the named hook
files and configured commands. Other programs those hooks invoke and other Git helpers remain
outside that approval. Review those dependencies before approving.

The [pull request handler tests](../../apps/server/src/mcp/toolkits/pullRequests/handlers.test.ts)
cover consent, changed hooks and clients without an input prompt. A decline stops the push.
A client without prompt support can still push with hooks disabled. The
[client input handler](../../apps/server/src/mcp/McpClientInput.ts) also supports clients that
return the answer on a later call. A handler that requests input has to tolerate running again.

## Files and asset URLs

The [workspace file API](../../apps/server/src/workspace/WorkspaceFileSystem.ts) and folder
search limit `filesystem:read` to registered projects, tracked folders and eligible worktrees.
An absolute path or a link into another registered workspace can still open that workspace’s
files. The server excludes its secrets directory and state databases. File opens reject
ambiguous hard links. Writes stay inside the selected workspace and exclude Git metadata.
The [filesystem tests](../../apps/server/src/workspace/WorkspaceFileSystem.test.ts) cover alias
changes during reads and writes. A shell command runs with the host permissions available to it.

[Signed asset URLs](../../apps/server/src/assets/AssetAccess.ts) grant access to whoever holds
the URL. A local file URL can be bound to the file's device and inode. A workspace HTML preview
can also serve eligible resources from the page's directory and subdirectories. Keep signed URLs
out of screenshots and reports. An issued URL can remain usable until expiry after revocation
of the session that requested it.
