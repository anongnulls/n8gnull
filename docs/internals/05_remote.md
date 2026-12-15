# Remote environments

A **route** tells a client how to reach a server. A **session** determines what the client
can do there. Server-to-server peer links are disabled. Start with
[environment authentication](./04_environment-auth.md) for permissions and revocation.

## Choosing a route

The [Add Environment dialog](../../apps/web/src/components/settings/AddEnvironmentDialog.tsx)
offers **Remote link** for a backend host and pairing code. A desktop bridge can also offer
**SSH**. Availability depends on the client, the server's listening address and network policy.
The [main WKWebView policy](../../apps/desktop/macos/main.m)
restricts the desktop workbench's network requests to loopback. A direct address that works in
a browser may therefore be unreachable from the desktop workbench.

- **Direct pairing.** Verify the destination before entering the pairing code from that
  environment. A loopback address names the machine running the client. A remote server
  listening only on its own loopback needs a route such as a tunnel.
- **Tailscale.** A reachable tailnet address can serve as the backend host. The server has an
  optional [Tailscale Serve integration](../../apps/server/src/server.ts). Pairing still applies.
- **SSH.** The [tunnel launcher](../../packages/ssh/src/tunnel.ts) connects to the selected host
  and can reuse an existing server or start one there. Cleanup checks launcher ownership before
  stopping a remote server. Losing a client connection alone tells you little about whether
  that server is still running.

A saved route can cause the client to contact that environment again on reconnect. To pause
connections, switch off the saved environment. See the [connection runtime](./09_connection-runtime.md)
for how removal differs from disconnection. For reporting instructions, see
[SECURITY.md](../../SECURITY.md).

## Identity is independent of the route

[Server environment initialization](../../apps/server/src/environment/ServerEnvironment.ts)
persists an environment ID across restarts. Multiple addresses can lead to the same environment.
Re-pairing an existing address updates that route. A different machine with a clone of the same
repository still has its own environment, grants and threads.

## Peer links

[Peer links](../../apps/server/src/peer/PeerLinks.ts) are disabled in this build. You can
still pair a client with a server and use an approved local MCP client.

Run `n8gnull environment list` to see saved link records without contacting their hosts.
To remove a record and its local credential, run `n8gnull environment unlink <id>`.
Revoke the old session on the other server separately. Unlinking sends no network request.

## Pairing from a browser

When the web client runs as a static site, its
[pairing parser](../../apps/web/src/hostedPairing.ts) reads the target host, a pairing code and
an optional label. Generated links put the code in the URL fragment. The parser also recognizes
older links with a code in the query. Use only a trusted client and keep the entire link private.
The browser still needs a route to the selected server.

## Desktop previews

The [macOS shell](../../apps/desktop/macos/main.m) creates child WKWebViews for previews.
A preview loads the URL it receives, so `localhost` refers to the Mac running the app.
Pairing with another environment does not automatically redirect that hostname. Use an address
reachable from the Mac. The desktop bridge exposes explicit port forwarding separately from
preview navigation. Stop a forward when you finish using it.
