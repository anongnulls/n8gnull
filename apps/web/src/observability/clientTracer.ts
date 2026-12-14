import * as Layer from "effect/Layer";
import type * as Tracer from "effect/Tracer";

export const serviceInstanceId = "n8gnull-local";

export function setDelegate(_next: Tracer.Tracer | null): void {}

export function hasDelegate(): boolean {
  return false;
}

export const layer = Layer.empty;
