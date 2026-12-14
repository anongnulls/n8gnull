import { createFileRoute } from "@tanstack/react-router";
import { PrivacySecuritySettings } from "../components/settings/PrivacySecuritySettings";

function SettingsAccessRoute() {
  return <PrivacySecuritySettings />;
}

export const Route = createFileRoute("/_chat/settings/access")({
  component: SettingsAccessRoute,
});
