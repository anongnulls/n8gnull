import * as SharedObservability from "@t3tools/shared/observability";
import * as Layer from "effect/Layer";

import * as ServerLogger from "../serverLogger.ts";
import * as BrowserTraceCollector from "./BrowserTraceCollector.ts";

/**
 * n8gnull zero-egress observability stub.
 * Preserves local structured logging while removing all OTLP/Axiom HTTP exporters and remote tracing.
 */
export const layer = Layer.mergeAll(
  ServerLogger.layer,
  BrowserTraceCollector.layerNoop,
  SharedObservability.layerOtlpSerialization("http/json"),
);
