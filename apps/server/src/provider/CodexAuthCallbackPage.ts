import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";

import { renderStatusPage } from "../statusPage.ts";

export const codexAuthReturnUrl = providerAuthReturnUrl;

export function codexAuthCallbackPage(
  success: boolean,
  returnUrl: string | undefined,
  nonce: string,
) {
  const destination = codexAuthReturnUrl(returnUrl);
  return renderStatusPage({
    state: success ? "signed-in" : "sign-in-failed",
    heading: success ? "You're signed in" : "Sign-in couldn't finish",
    description: success
      ? destination
        ? "Returning to the app…"
        : "You can close this tab and continue in the app."
      : "Return to the app and try signing in again.",
    destination,
    nonce,
  });
}
