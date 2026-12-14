import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Zero-egress stub for Cursor API key exchange (no remote HTTP from server). */
export const DEFAULT_CURSOR_API_ENDPOINT = "http://127.0.0.1:1";

export class CursorApiKeyDisabledError extends Schema.TaggedError<CursorApiKeyDisabledError>()(
  "CursorApiKeyDisabledError",
  { message: Schema.String },
) {}

export const exchangeCursorApiKey = Effect.fn("exchangeCursorApiKey")(function* (
  _apiKey: string,
): Effect.fn.Return<string, CursorApiKeyDisabledError> {
  return yield* new CursorApiKeyDisabledError({
    message: "Direct Cursor API HTTP requests from the server are disabled in n8gnull.",
  });
});
