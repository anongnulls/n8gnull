// Startup and sign-in can both happen before the web bundle is available.
// Keep the layout self-contained and render all dynamic copy as text.
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const styles = `
  :root {
    color-scheme: light dark;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --ground: #ffffff;
    --surface: #f5f5f5;
    --ink: #141414;
    --secondary: #525252;
    --fg-strong: #000000;
    background: var(--ground);
    color: var(--ink);
    scrollbar-color: var(--secondary) var(--ground);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --ground: #000000;
      --surface: #0d0d0d;
      --ink: #ebebeb;
      --secondary: #b0b0b0;
      --fg-strong: #ffffff;
    }
  }
  a:focus-visible { outline: 0; }
  ::selection { background: var(--fg-strong); color: var(--ground); }
  body { box-sizing: border-box; margin: 0; min-height: 100svh; display: grid; place-items: center; padding: 24px; }
  main { width: min(100%, 440px); overflow-wrap: anywhere; }
  .status { display: grid; place-items: center; width: 40px; height: 40px; border-radius: 50%; margin-bottom: 20px; font-size: 20px; font-weight: 600; color: var(--fg-strong); background: var(--surface); }
  h1 { margin: 0; font-size: 24px; line-height: 1.25; font-weight: 600; letter-spacing: -.025em; color: var(--fg-strong); }
  p { margin: 12px 0 0; font-size: 15px; line-height: 1.6; }
  p + p { color: var(--secondary); }
  a { display: inline-flex; align-items: center; gap: 8px; margin-top: 24px; padding: 12px 16px; border-radius: 8px; font-size: 14px; font-weight: 500; text-decoration: none; }
  a, .error { background: var(--fg-strong); color: var(--ground); }
  a::selection, .error::selection { background: var(--ground); color: var(--fg-strong); }
  a:focus-visible::after, a:hover::after { content: "→"; }
`;

type StatusPage = {
  readonly heading: string;
  readonly description: string;
  readonly hint?: string;
} & (
  | { readonly state: "starting"; readonly refreshSeconds?: 1 | 2 }
  | { readonly state: "error" }
  | {
      readonly state: "signed-in" | "sign-in-failed";
      readonly destination: string | undefined;
      readonly nonce: string;
    }
);

export function renderStatusPage(page: StatusPage): string {
  const title = escapeHtml(page.heading);
  const destination = "destination" in page && page.destination ? escapeHtml(page.destination) : "";
  const refresh =
    page.state === "starting"
      ? String(page.refreshSeconds ?? 1)
      : page.state === "signed-in" && destination
        ? `1;url=${destination}`
        : "";
  const status =
    page.state === "starting"
      ? '<div aria-hidden="true" class="status">◌</div>'
      : page.state === "signed-in"
        ? '<div aria-hidden="true" class="status">✓</div>'
        : '<div aria-hidden="true" class="status error">!</div>';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>${title}</title>
    ${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ""}
    <style>${styles}</style>
  </head>
  <body>
    <main>
      ${status}
      <h1>${title}</h1>
      <p>${escapeHtml(page.description)}</p>
      ${page.hint ? `<p>${escapeHtml(page.hint)}</p>` : ""}
      ${destination ? `<a href="${destination}">Return to the app</a>` : ""}
    </main>
    ${"nonce" in page ? `<script nonce="${escapeHtml(page.nonce)}">history.replaceState(null,"","/auth/callback");</script>` : ""}
  </body>
</html>`;
}
