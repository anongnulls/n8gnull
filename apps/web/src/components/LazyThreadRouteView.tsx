import { lazy } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "../lib/chunkReloadGuard";

const loadThreadRouteView = () =>
  import("./ThreadRouteView").then((module) => ({ default: module.ThreadRouteView }));

// Keep speculative fetch failures separate from failures opening a thread.
export function preloadThreadRouteView() {
  preloadChunk(loadThreadRouteView);
}

export const LazyThreadRouteView = lazy(() => trackRequiredChunkLoad(loadThreadRouteView));
