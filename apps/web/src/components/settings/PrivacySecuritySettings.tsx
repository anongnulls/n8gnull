/* oxlint-disable t3code/no-untranslated-copy -- n8gnull is English-only (non-English locales stripped by design). */
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import { networkHost } from "../../lib/networkDestinations";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

async function privacyRequestHeaders(includeJsonContentType: boolean): Promise<HeadersInit> {
  const headers: Record<string, string> = {};
  if (includeJsonContentType) {
    headers["content-type"] = "application/json";
  }
  try {
    const token = await window.desktopBridge?.getLocalEnvironmentBearerToken?.();
    if (typeof token === "string" && token.length > 0) {
      headers.authorization = `Bearer ${token}`;
    }
  } catch {
    // Web mode uses same-origin/session cookies.
  }
  return headers;
}

async function parseErrorMessage(res: Response): Promise<string> {
  const raw = (await res.text().catch(() => "")).trim();
  if (!raw) return `Privacy update failed (HTTP ${res.status}).`;
  try {
    const parsed = JSON.parse(raw) as { message?: unknown; reason?: unknown; code?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    if (typeof parsed.reason === "string" && parsed.reason.trim()) return parsed.reason.trim();
    if (typeof parsed.code === "string" && parsed.code.trim()) {
      return `Privacy update rejected (${parsed.code.trim()}).`;
    }
  } catch {
    // Plain-text error body from server validation.
  }
  return raw;
}

const CookieGrantTier = Schema.Literals(["single-thread", "thread-tree", "standing-domain"]);
const ScopedCookieGrant = Schema.Struct({
  id: Schema.String,
  domains: Schema.Array(Schema.String),
  tier: CookieGrantTier,
  threadId: Schema.optionalKey(Schema.String),
  threadTreeId: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.String),
});
export type ScopedCookieGrantView = typeof ScopedCookieGrant.Type;

const PrivacyReport = Schema.Struct({
  authenticated: Schema.Literal(true),
  firewall: Schema.Struct({
    active: Schema.Boolean,
    recentBlocks: Schema.optionalKey(Schema.Array(Schema.Struct({ target: Schema.String }))),
    blockedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  vault: Schema.Struct({ mode: Schema.NonEmptyString, unlocked: Schema.Boolean }),
  policy: Schema.Struct({
    browserImportOptIn: Schema.Boolean,
    childTelemetryOptOut: Schema.Boolean,
    mcpCrossProjectOptIn: Schema.Boolean,
    layoutCommandsOptIn: Schema.Boolean,
  }),
  envLocks: Schema.Struct({
    browserImportOptIn: Schema.optionalKey(Schema.String),
    childTelemetryOptOut: Schema.optionalKey(Schema.String),
    mcpCrossProjectOptIn: Schema.optionalKey(Schema.String),
    layoutCommandsOptIn: Schema.optionalKey(Schema.String),
  }),
  cookieGrants: Schema.Array(ScopedCookieGrant),
});
const isPrivacyReport = Schema.is(PrivacyReport);
const isUnauthenticated = Schema.is(Schema.Struct({ authenticated: Schema.Literal(false) }));
type PrivacyPrefs = typeof PrivacyReport.Type.policy;
type PrivacyState = "loading" | "unavailable" | "unauthenticated" | typeof PrivacyReport.Type;

async function readPrivacyReport(response: Response): Promise<PrivacyState> {
  if (response.status === 401) return "unauthenticated";
  if (!response.ok) return "unavailable";
  const data: unknown = await response.json();
  if (isUnauthenticated(data)) return "unauthenticated";
  return isPrivacyReport(data) ? data : "unavailable";
}

async function loadReport(signal: AbortSignal, onReport: (next: PrivacyState) => void) {
  try {
    const url = resolvePrimaryEnvironmentHttpUrl("/api/privacy");
    const headers = await privacyRequestHeaders(false);
    if (signal.aborted) return;
    const response = await fetch(url, {
      credentials: "include",
      headers,
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    const next = await readPrivacyReport(response);
    if (!signal.aborted) onReport(next);
  } catch {
    if (!signal.aborted) onReport("unavailable");
  }
}

const DEFAULT_PRIVACY_PREFS: PrivacyPrefs = {
  browserImportOptIn: false,
  childTelemetryOptOut: true,
  mcpCrossProjectOptIn: false,
  layoutCommandsOptIn: false,
};

type CookieGrantTier = ScopedCookieGrantView["tier"];

const GRANT_TIER_LABELS: Record<CookieGrantTier, string> = {
  "single-thread": "Single thread",
  "thread-tree": "Thread tree",
  "standing-domain": "Standing domain",
};

const GRANT_TIERS: ReadonlyArray<CookieGrantTier> = [
  "single-thread",
  "thread-tree",
  "standing-domain",
];

const VAULT_MODE_LABELS: Record<string, string> = {
  "unattended-keyfile": "Local keyfile",
  "systemd-creds": "systemd-creds",
  "passphrase-memory": "Passphrase",
  "key-fd": "Key FD",
};

const isGrantTier = Schema.is(CookieGrantTier);

// Earlier releases shared these keys with other apps on the same origin. Only
// read them on request. Never rehydrate a store, attachment, command or grant.
function reviewEarlierPrompts(): string[] {
  const prompts: string[] = [];
  for (const key of [
    "t3code:prompt-stash:v2",
    "t3code:prompt-stash:v1",
    "t3code:composer-drafts:v1",
  ]) {
    const raw = window.localStorage.getItem(key);
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !("state" in parsed)) continue;
      const state = parsed.state;
      if (!state || typeof state !== "object") continue;
      const entries: unknown[] =
        "entries" in state && Array.isArray(state.entries) ? state.entries : [];
      const drafts = "draftsByThreadKey" in state ? state.draftsByThreadKey : null;
      const values: unknown[] = drafts && typeof drafts === "object" ? Object.values(drafts) : [];
      for (const item of [...entries, ...values]) {
        if (
          item &&
          typeof item === "object" &&
          "prompt" in item &&
          typeof item.prompt === "string" &&
          item.prompt.trim()
        ) {
          prompts.push(item.prompt);
        }
      }
    } catch {
      // A damaged record must not block recovery from the other stores.
    }
  }
  return prompts;
}

function EarlierPromptText() {
  const [review, setReview] = useState<{ prompts: string[]; index: number } | "blocked" | null>(
    null,
  );
  const showing = review !== null;
  const toggleReview = () => {
    if (showing) return setReview(null);
    try {
      setReview({ prompts: reviewEarlierPrompts(), index: 0 });
    } catch {
      setReview("blocked");
    }
  };
  return (
    <SettingsSection id="privacy-earlier-prompts" title="Local prompt recovery">
      <SettingsRow
        title="Earlier stashes and drafts"
        description="Earlier versions shared storage with other apps at this address. Only review your own data. Copy text without changing originals. Attachments and permissions stay separate."
        control={
          <Button size="sm" variant="outline" onClick={toggleReview} aria-expanded={showing}>
            {showing ? "Hide text" : "Review text"}
          </Button>
        }
      />
      {review === "blocked" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Browser storage is unavailable.
        </p>
      ) : review && review.prompts.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground">
          No earlier prompt text found at this address.
        </p>
      ) : review ? (
        <div className="flex flex-col gap-2 pb-3">
          <textarea
            readOnly
            spellCheck={false}
            aria-label="Earlier prompt text"
            className="min-h-32 resize-y rounded-md bg-muted p-3 text-sm text-foreground"
            value={review.prompts[review.index]}
          />
          <div className="flex items-center justify-end gap-3">
            <span className="text-sm text-muted-foreground" aria-live="polite">
              {review.index + 1} of {review.prompts.length}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={review.index === 0}
              onClick={() => setReview({ ...review, index: review.index - 1 })}
            >
              Previous
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={review.index + 1 === review.prompts.length}
              onClick={() => setReview({ ...review, index: review.index + 1 })}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsSection>
  );
}

export function PrivacySecuritySettings() {
  const environment = usePrimaryEnvironment();
  const canEdit = useEnvironmentScope(
    environment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const connected = environment?.connection.phase === "connected";
  // A report belongs to one connected session. Never carry it across a disconnect.
  return (
    <PrivacyPanel
      key={connected ? environment.environmentId : null}
      connected={connected}
      canEdit={canEdit}
    />
  );
}

function PrivacyPanel({ connected, canEdit }: { connected: boolean; canEdit: boolean }) {
  const setting = useSearchableSetting();
  const [state, setState] = useState<PrivacyState>(connected ? "loading" : "unavailable");
  const [saving, setSaving] = useState(false);
  const [grantDomain, setGrantDomain] = useState("");
  const [grantTier, setGrantTier] = useState<CookieGrantTier>("single-thread");
  const [grantScopeId, setGrantScopeId] = useState("");
  const session = useRef<AbortController | null>(null);
  const report = typeof state === "object" ? state : null;
  const prefs = report?.policy ?? DEFAULT_PRIVACY_PREFS;
  const envLocks = report?.envLocks ?? {};
  const grants = report?.cookieGrants;
  const firewall = report?.firewall;
  const blockedHosts = new Set(
    firewall?.recentBlocks?.map(({ target }) => networkHost(target, true) ?? "Unknown host"),
  );
  const vault = report?.vault;
  const controlsDisabled = !report || !canEdit || saving;
  const nativeShellImportUnavailable = Boolean(window.desktopBridge?.preview);
  const browserImportLocked = nativeShellImportUnavailable || Boolean(envLocks.browserImportOptIn);
  const browserImportStatus = nativeShellImportUnavailable
    ? "External browser cookie import is not available in the native macOS shell yet."
    : envLocks.browserImportOptIn;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the connected server on mount.
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    session.current = controller;
    void loadReport(controller.signal, setState);
    return () => controller.abort();
  }, [connected]);

  const postPrivacyUpdate = async (
    payload: Record<string, unknown>,
    successTitle: string,
  ): Promise<boolean> => {
    const signal = session.current?.signal;
    if (controlsDisabled || !signal || signal.aborted) return false;
    setSaving(true);
    try {
      const url = resolvePrimaryEnvironmentHttpUrl("/api/privacy");
      const headers = await privacyRequestHeaders(true);
      if (signal.aborted) return false;
      const response = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      const next = await readPrivacyReport(response);
      if (signal.aborted) return false;
      setState(next);
      if (typeof next === "object") {
        toastManager.add({ type: "success", title: successTitle });
        return true;
      }
      toastManager.add({
        type: "error",
        title: response.ok
          ? "Could not confirm the update. Refresh the server status."
          : await parseErrorMessage(response),
      });
      return false;
    } catch {
      if (!signal.aborted) {
        setState("unavailable");
        toastManager.add({
          type: "error",
          title: "Unable to confirm the privacy settings update.",
        });
      }
      return false;
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  };

  const updatePref = <K extends keyof PrivacyPrefs>(key: K, value: PrivacyPrefs[K]) => {
    void postPrivacyUpdate({ policy: { [key]: value } }, "Updated privacy policy");
  };

  const addGrant = () => {
    const domains = grantDomain
      .split(",")
      .map((d) => d.trim())
      .filter(Boolean);
    if (domains.length === 0 || domains.some((d) => d.includes("*"))) {
      toastManager.add({
        type: "error",
        title: "Enter exact target domains (e.g. app.example.com). Wildcards are not allowed.",
      });
      return;
    }
    if (grantTier === "single-thread" && !grantScopeId.trim()) {
      toastManager.add({
        type: "error",
        title: "Single-thread grants require a target Thread ID.",
      });
      return;
    }
    if (grantTier === "thread-tree" && !grantScopeId.trim()) {
      toastManager.add({
        type: "error",
        title: "Thread-tree grants require a root Thread Tree ID.",
      });
      return;
    }
    const payload = {
      grant: {
        tier: grantTier,
        domains,
        ...(grantTier === "single-thread" ? { threadId: grantScopeId.trim() } : {}),
        ...(grantTier === "thread-tree" ? { threadTreeId: grantScopeId.trim() } : {}),
      },
    };
    void (async () => {
      const ok = await postPrivacyUpdate(
        payload,
        `Added ${GRANT_TIER_LABELS[grantTier].toLowerCase()} grant for ${domains.join(", ")}`,
      );
      if (ok) {
        setGrantDomain("");
        setGrantScopeId("");
      }
    })();
  };

  const revokeGrant = (id: string) => {
    void postPrivacyUpdate({ revokeGrantId: id }, "Revoked scoped cookie grant");
  };

  const wipeAllPreviewSessions = async () => {
    const preview = window.desktopBridge?.preview;
    if (preview?.wipeAllPreviewSessions) {
      setSaving(true);
      try {
        await preview.wipeAllPreviewSessions();
      } catch {
        setSaving(false);
        toastManager.add({ type: "error", title: "Could not clear Preview sessions and cookies." });
        return;
      }
    }
    await postPrivacyUpdate(
      { wipeAllGrants: true },
      preview?.wipeAllPreviewSessions
        ? "Cleared Preview sessions and cookie grants"
        : "Cleared cookie grants",
    );
  };

  const firewallSetting = setting("privacy-egress-firewall");
  const vaultSetting = setting("privacy-vault-status");

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="privacy-zero-egress"
        title="Server privacy"
        description="Refresh to see the latest report. Counts cover blocked attempts on this server across all tasks."
        headerAction={
          <Button
            variant="outline"
            size="sm"
            disabled={!connected || saving || state === "loading"}
            onClick={() => {
              if (!session.current) return;
              setState("loading");
              void loadReport(session.current.signal, setState);
            }}
          >
            Refresh
          </Button>
        }
      >
        <SettingsRow
          id={firewallSetting.id}
          title={
            <span className="flex min-w-0 flex-wrap items-center gap-2" aria-live="polite">
              <span className="min-w-0 truncate">{firewallSetting.title}</span>
              {firewall ? (
                <>
                  <Badge size="sm" variant={firewall.active ? "success" : "warning"}>
                    <span aria-hidden="true">{firewall.active ? "✓" : "!"}</span>
                    <span>{firewall.active ? "Active" : "Inactive"}</span>
                  </Badge>
                  <span className="text-xs font-normal text-muted-foreground tabular-nums">
                    {firewall.blockedCount} blocked
                  </span>
                </>
              ) : (
                <span className="text-xs font-normal text-muted-foreground">
                  {state === "loading"
                    ? "Checking…"
                    : state === "unauthenticated"
                      ? "Authentication required"
                      : "Status unavailable"}
                </span>
              )}
            </span>
          }
          description={
            !connected
              ? "Connect to the local server to view privacy settings."
              : state === "unauthenticated"
                ? "Sign in or reopen the desktop environment, then refresh."
                : report && !canEdit
                  ? "Your session has read-only access."
                  : "This report excludes independent agent processes and interactive web previews."
          }
        />
        {blockedHosts.size > 0 ? (
          <SettingsRow
            title="Recently blocked destinations"
            description="These attempts were blocked. Successful connections and the originating task are unknown."
          >
            <ul className="space-y-1 py-2 font-mono text-xs break-all">
              {[...blockedHosts].map((host) => (
                <li key={host}>{host}</li>
              ))}
            </ul>
          </SettingsRow>
        ) : null}
        <SettingsRow
          title="Tool network activity"
          description="Expand a tool in the conversation to inspect its inputs and search results. Actual destinations contacted by tools and external clients are unknown."
        />
      </SettingsSection>

      <SettingsSection
        id="privacy-preview-import"
        title="Preview & browser import"
        description="User Interactive Preview runs in an isolated persistent WKWebsiteDataStore blocked from agent automation. Agent Automation Preview runs in an ephemeral nonPersistentDataStore."
      >
        <SettingsRow
          {...setting("privacy-wipe-preview-sessions")}
          description={
            window.desktopBridge?.preview?.wipeAllPreviewSessions
              ? "Clear Preview sessions, imported cookies and active cookie grants."
              : "Clear all active cookie grants. Clear Preview sessions from the desktop app."
          }
          control={
            <Button
              variant="outline"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void wipeAllPreviewSessions()}
            >
              Wipe
            </Button>
          }
        />

        <SettingsRow
          {...setting("privacy-browser-import")}
          description="Default OFF. External browser cookie import is not available in the native macOS shell yet; browser databases are never probed."
          status={browserImportStatus}
          resetAction={
            report &&
            !browserImportLocked &&
            prefs.browserImportOptIn !== DEFAULT_PRIVACY_PREFS.browserImportOptIn ? (
              <SettingResetButton
                ariaLabel="Reset domain-scoped cookie import to default"
                disabled={controlsDisabled}
                onClick={() =>
                  updatePref("browserImportOptIn", DEFAULT_PRIVACY_PREFS.browserImportOptIn)
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={nativeShellImportUnavailable ? false : prefs.browserImportOptIn}
              mixed={!report && !nativeShellImportUnavailable}
              disabled={controlsDisabled || browserImportLocked}
              onCheckedChange={(checked) => updatePref("browserImportOptIn", Boolean(checked))}
              aria-label="Domain-scoped cookie import"
            />
          }
        />

        <SettingsRow
          {...setting("privacy-cookie-grants")}
          description="Allowlists exact domains copied from User Preview into ephemeral Agent Preview sessions. Wildcards (*) are forbidden."
        >
          <div className="space-y-3 pt-3 pb-2">
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={grantTier}
                disabled={controlsDisabled}
                onValueChange={(value) => {
                  if (isGrantTier(value)) setGrantTier(value);
                }}
              >
                <SelectTrigger size="sm" className="w-full sm:w-44" aria-label="Cookie grant tier">
                  <SelectValue>{GRANT_TIER_LABELS[grantTier]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {GRANT_TIERS.map((tier) => (
                    <SelectItem hideIndicator key={tier} value={tier}>
                      {GRANT_TIER_LABELS[tier]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Input
                size="sm"
                className="min-w-48 flex-1"
                autoCapitalize="none"
                spellCheck={false}
                aria-label="Exact grant domain"
                placeholder="app.example.com"
                disabled={controlsDisabled}
                value={grantDomain}
                onChange={(e) => setGrantDomain(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") addGrant();
                }}
              />
              {grantTier !== "standing-domain" ? (
                <Input
                  size="sm"
                  className="w-full sm:w-44"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-label="Target thread or tree ID"
                  placeholder={grantTier === "single-thread" ? "Thread ID" : "Root tree ID"}
                  disabled={controlsDisabled}
                  value={grantScopeId}
                  onChange={(e) => setGrantScopeId(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addGrant();
                  }}
                />
              ) : null}
              <Button variant="outline" size="sm" disabled={controlsDisabled} onClick={addGrant}>
                <PlusIcon />
                Add grant
              </Button>
            </div>

            {!grants ? (
              <p className="text-xs text-muted-foreground">Cookie grant status unavailable.</p>
            ) : grants.length === 0 ? (
              <p className="text-xs text-muted-foreground">No active cookie grants.</p>
            ) : (
              <ul className="space-y-1.5">
                {grants.map((grant) => (
                  <li
                    key={grant.id}
                    className="flex items-center justify-between gap-3 rounded-md bg-muted/40 px-3 py-2"
                  >
                    <div className="min-w-0 truncate">
                      <span className="font-mono text-sm font-medium text-foreground">
                        {grant.domains.join(", ")}
                      </span>
                      <span className="ml-2 text-xs text-muted-foreground">
                        {GRANT_TIER_LABELS[grant.tier]}
                        {grant.threadId ? ` · thread ${grant.threadId}` : ""}
                        {grant.threadTreeId ? ` · tree ${grant.threadTreeId}` : ""}
                      </span>
                    </div>
                    <Button
                      variant="ghost-muted"
                      size="xs"
                      disabled={controlsDisabled}
                      onClick={() => revokeGrant(grant.id)}
                    >
                      Revoke
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </SettingsRow>
      </SettingsSection>

      <SettingsSection id="privacy-agent-isolation" title="Agent CLIs & MCP isolation">
        <SettingsRow
          {...setting("privacy-child-telemetry-opt-out")}
          description="Ask local agent clients to disable optional telemetry. Each client controls which signals it honors. Sign-in, usage reporting and other required provider requests may continue."
          status={envLocks.childTelemetryOptOut}
          resetAction={
            report &&
            !envLocks.childTelemetryOptOut &&
            prefs.childTelemetryOptOut !== DEFAULT_PRIVACY_PREFS.childTelemetryOptOut ? (
              <SettingResetButton
                ariaLabel="Reset child CLI telemetry opt-out to default"
                disabled={controlsDisabled}
                onClick={() =>
                  updatePref("childTelemetryOptOut", DEFAULT_PRIVACY_PREFS.childTelemetryOptOut)
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={prefs.childTelemetryOptOut}
              mixed={!report}
              disabled={controlsDisabled || Boolean(envLocks.childTelemetryOptOut)}
              onCheckedChange={(checked) => updatePref("childTelemetryOptOut", Boolean(checked))}
              aria-label="Child CLI telemetry opt-out"
            />
          }
        />

        <SettingsRow
          {...setting("privacy-mcp-cross-project")}
          description="Default OFF. Keeps local /mcp sessions strictly scoped to the calling thread's project."
          status={envLocks.mcpCrossProjectOptIn}
          resetAction={
            report &&
            !envLocks.mcpCrossProjectOptIn &&
            prefs.mcpCrossProjectOptIn !== DEFAULT_PRIVACY_PREFS.mcpCrossProjectOptIn ? (
              <SettingResetButton
                ariaLabel="Reset cross-project /mcp queries to default"
                disabled={controlsDisabled}
                onClick={() =>
                  updatePref("mcpCrossProjectOptIn", DEFAULT_PRIVACY_PREFS.mcpCrossProjectOptIn)
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={prefs.mcpCrossProjectOptIn}
              mixed={!report}
              disabled={controlsDisabled || Boolean(envLocks.mcpCrossProjectOptIn)}
              onCheckedChange={(checked) => updatePref("mcpCrossProjectOptIn", Boolean(checked))}
              aria-label="Cross-project /mcp queries"
            />
          }
        />

        <SettingsRow
          {...setting("privacy-layout-commands")}
          description="Default OFF. Requires explicit per-command approval and scrubs SSH_AUTH_SOCK and provider tokens from the command environment."
          status={envLocks.layoutCommandsOptIn}
          resetAction={
            report &&
            !envLocks.layoutCommandsOptIn &&
            prefs.layoutCommandsOptIn !== DEFAULT_PRIVACY_PREFS.layoutCommandsOptIn ? (
              <SettingResetButton
                ariaLabel="Reset repository worktreeLayout commands to default"
                disabled={controlsDisabled}
                onClick={() =>
                  updatePref("layoutCommandsOptIn", DEFAULT_PRIVACY_PREFS.layoutCommandsOptIn)
                }
              />
            ) : null
          }
          control={
            <Switch
              checked={prefs.layoutCommandsOptIn}
              mixed={!report}
              disabled={controlsDisabled || Boolean(envLocks.layoutCommandsOptIn)}
              onCheckedChange={(checked) => updatePref("layoutCommandsOptIn", Boolean(checked))}
              aria-label="Repository worktree layout commands"
            />
          }
        />
      </SettingsSection>

      <SettingsSection id="privacy-local-vault" title="Local vault">
        <SettingsRow
          id={vaultSetting.id}
          title={
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 truncate">{vaultSetting.title}</span>
              {vault ? (
                <>
                  <Badge size="sm" variant={vault.unlocked ? "success" : "warning"}>
                    <span aria-hidden="true">{vault.unlocked ? "✓" : "!"}</span>
                    <span>{vault.unlocked ? "Ready" : "Locked"}</span>
                  </Badge>
                  <span className="text-xs font-normal text-muted-foreground">
                    {VAULT_MODE_LABELS[vault.mode] ?? vault.mode}
                  </span>
                </>
              ) : (
                <span className="text-xs font-normal text-muted-foreground">
                  Vault status unavailable
                </span>
              )}
            </span>
          }
          description="The server can read the key from a local file with owner-only permissions, Linux systemd credentials or a supplied file descriptor."
        />
      </SettingsSection>
      <EarlierPromptText />
    </SettingsPageContainer>
  );
}
