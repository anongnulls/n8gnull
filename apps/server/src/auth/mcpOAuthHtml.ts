import { renderStatusPage } from "../statusPage.ts";

export function renderErrorPage(description: string): string {
  return renderStatusPage({
    state: "error",
    heading: "This sign-in cannot continue",
    description,
    hint: "Close this page and start the sign-in again from your agent.",
  });
}
