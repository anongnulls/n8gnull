import React from "react";
import ReactDOM from "react-dom/client";

import "./index.css";
import "./n8gnull-theme.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { trackScrollActivity } from "./lib/scrollActivity";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { preloadThreadRouteView } from "./components/LazyThreadRouteView";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
const stopTrackingScrollActivity = trackScrollActivity();
import.meta.hot?.dispose(() => {
  stopTrackingKeyboardLayout();
  stopTrackingScrollActivity();
});

const router = startAppServices();
const app = <AppRoot router={router} />;

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
  const chatRoute = router.routesById["/_chat"];
  const matched = router.getMatchedRoutes(router.state.location.pathname);
  const routeParams = matched?.routeParams;
  if (routeParams?.draftId || (routeParams?.environmentId && routeParams.threadId)) {
    preloadThreadRouteView();
  }
  if (Array.isArray(matched?.matchedRoutes) && matched.matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

export const startup = initialRouteLoad
  .then(whenLocaleReady)
  .then(() => {
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>{app}</React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
