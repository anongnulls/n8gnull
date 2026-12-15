import {
  AuthMcpClientAccess,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type PeerLinkName,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { LINKED_ENVIRONMENTS_OFF } from "./peerProtocol.ts";

export { LINKED_ENVIRONMENTS_OFF };

/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "n8gnull · ";

/** Compatibility surface for local inspection and removal of saved links. */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Always false in the local server. */
    readonly enabled: Effect.Effect<boolean>;
    /** Non-undefined reason string if linked environments are disabled by policy. */
    readonly disabled?: string | undefined;
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (
      input: PeerLinkCreateInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets a saved link and its local secret without contacting the peer. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** Records the outcome of a call, so listing shows whether the peer answered last time. */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly label: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly fenced: number;
}

const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const enabled = Effect.succeed(false);
  const disabled: string | undefined = LINKED_ENVIRONMENTS_OFF;
  const deny = () =>
    Effect.fail(new PeerLinkError({ reason: "disabled", message: LINKED_ENVIRONMENTS_OFF }));

  // Show enough local metadata to remove an old link, without resolving a host or reading a token.
  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* sql<PeerLinkRow>`
      SELECT environment_id, label, access, linked_at, expires_at, last_reached_at, fenced
      FROM peer_environment_links ORDER BY label, environment_id
    `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        return {
          environmentId: EnvironmentId.make(row.environment_id),
          label: row.label,
          urls: [],
          access: yield* decodeAccess(row.access),
          linkedAt: DateTime.makeUnsafe(row.linked_at),
          expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
          lastReachedAt:
            row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
          status: "unreachable" as const,
          lastError: LINKED_ENVIRONMENTS_OFF,
        };
      }).pipe(Effect.catch(failStorage)),
    );
  });

  const unlink: PeerLinks["Service"]["unlink"] = (environmentId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const deleted = yield* sql<{ secret_name: string }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
        RETURNING secret_name
      `;
          for (const { secret_name } of deleted) {
            // A bad imported row must never remove an unrelated secret.
            if (/^peer-link-[0-9a-f]{32}$/u.test(secret_name)) yield* secrets.remove(secret_name);
          }
          return { removed: deleted.length > 0, endedThere: false };
        }),
      )
      .pipe(Effect.catch(failStorage));

  return PeerLinks.of({
    enabled,
    disabled,
    link: deny,
    linkUnlessLinked: deny,
    list,
    names: Effect.succeed([]),
    get: Effect.fn("PeerLinks.get")(() => Effect.succeedNone),
    unlink,
    resolve: deny,
    recordOutcome: Effect.fn("PeerLinks.recordOutcome")(() => Effect.void),
    recordExpiry: Effect.fn("PeerLinks.recordExpiry")(() => Effect.void),
  });
});

export const layer = Layer.effect(PeerLinks, make);
