import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

/** Accept previous/current windows for token lifetime and the next window for WSL clock lag. */
export const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;

const utf8 = (value: string) => new TextEncoder().encode(value);

function windowIndex(nowMs: number): number {
  return Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
}

// Untraced: an inner step of the named callers below, run up to three times per check.
const deriveToken = Effect.fnUntraced(function* (secret: string, window: number) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(secret));
  return Hex.encode(yield* mac.sign(key, utf8(`t3-desktop-bootstrap:${window}`)));
}, Effect.orDie);

export const currentDesktopBootstrapToken = Effect.fn("desktopBootstrapToken.current")(
  (secret: string, nowMs: number) => deriveToken(secret, windowIndex(nowMs)),
);

export const isValidDesktopBootstrapToken = Effect.fn("desktopBootstrapToken.isValid")(function* (
  secret: string,
  token: string,
  nowMs: number,
) {
  const presented = utf8(token);
  const current = windowIndex(nowMs);
  for (const window of [current - 1, current, current + 1]) {
    if (Mac.timingSafeEqual(utf8(yield* deriveToken(secret, window)), presented)) return true;
  }
  return false;
});

// Independent services publish only an owner-readable, per-process key. A client
// sends a short-lived authenticated nonce; the service records each use in memory.
const signAttachNonce = Effect.fnUntraced(function* (secret: string, nonce: string) {
  const mac = yield* Mac.Mac;
  const key = yield* Mac.key(Mac.hmacSha256, utf8(secret));
  return Hex.encode(yield* mac.sign(key, utf8(`desktop-attach:${nonce}`)));
}, Effect.orDie);

export const currentDesktopAttachTicket = Effect.fnUntraced(function* (secret: string, nowMs: number) {
  const random = yield* SecureRandom.SecureRandom;
  const salt = yield* random.randomBytes(12).pipe(Effect.orDie);
  const nonce = Math.floor(nowMs / 1000).toString(16).padStart(8, "0") + Hex.encode(salt);
  return `attach.${nonce}.${yield* signAttachNonce(secret, nonce)}`;
});

export const verifyDesktopAttachTicket = Effect.fnUntraced(function* (
  secret: string,
  ticket: string,
  nowMs: number,
) {
  const match = /^attach\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(ticket);
  const nonce = match?.[1];
  const signature = match?.[2];
  if (!nonce || !signature) return undefined;
  const issuedAtMs = Number.parseInt(nonce.slice(0, 8), 16) * 1000;
  const expiresAtMs = issuedAtMs + 60_000;
  if (nowMs < issuedAtMs || nowMs >= expiresAtMs) return undefined;
  const expected = yield* signAttachNonce(secret, nonce);
  if (!Mac.timingSafeEqual(utf8(expected), utf8(signature))) return undefined;
  return { nonce, expiresAtMs };
});
