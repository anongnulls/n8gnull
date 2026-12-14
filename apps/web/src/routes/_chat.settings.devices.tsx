import { createFileRoute, Navigate } from "@tanstack/react-router";

function DevicesSettingsRedirect() {
  return <Navigate to="/settings/general" replace />;
}

export const Route = createFileRoute("/_chat/settings/devices")({
  component: DevicesSettingsRedirect,
});
