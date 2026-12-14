import { createFileRoute, Navigate } from "@tanstack/react-router";

function VoiceSettingsRedirect() {
  return <Navigate to="/settings/general" replace />;
}

export const Route = createFileRoute("/_chat/settings/voice")({
  component: VoiceSettingsRedirect,
});
