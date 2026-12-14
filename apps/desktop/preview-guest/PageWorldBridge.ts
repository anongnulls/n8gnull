import { installPageWorld } from "./PageWorld.ts";

/** In WKWebView pageWorld, the user script runs directly in the page's world. */
export const pageWorld = installPageWorld();
