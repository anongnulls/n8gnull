/* n8gnull Native macOS Security, Zero-Egress, Isolation, & Monochrome Hardening.
 *
 * Isolated hardening module owned by n8gnull so upstream n3code merges touch
 * only minimal hook points in apps/desktop/macos/main.m. */

#pragma once

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

NS_ASSUME_NONNULL_BEGIN

/** Returns YES iff `url` is strictly loopback (127.0.0.1 / localhost / ::1) or about:blank. */
BOOL n8gnullIsLoopbackURL(NSURL *_Nullable url);

/** Returns YES iff `url` is safe to hand off to NSWorkspace (strictly http: or https: with non-empty host). */
BOOL n8gnullIsSafeExternalURL(NSURL *_Nullable url);
BOOL n8gnullIsAppOrigin(NSURL *_Nullable url, NSURL *_Nullable target);

/** Returns YES iff `url` uses the n8gnull:// custom deep-link scheme. */
BOOL n8gnullIsDeepLinkURL(NSURL *_Nullable url);

/** Returns the JSON string for the strict loopback-only WKContentRuleList. */
NSString *n8gnullLoopbackContentRuleListJson(void);

/** Compiles and attaches a strict loopback-only WKContentRuleList to `ucc` (main shell zero-egress wall). */
void n8gnullInstallLoopbackContentRuleList(WKUserContentController *ucc,
                                           void (^completion)(BOOL installed));

/** Dedicated persistent WKWebsiteDataStore for the main n8gnull shell (isolated from all previews). */
WKWebsiteDataStore *n8gnullMainShellDataStore(void);

/** Dedicated persistent WKWebsiteDataStore for User Interactive Previews (isolated from main shell & agents). */
WKWebsiteDataStore *n8gnullUserPreviewDataStore(void);

/** Ephemeral in-memory WKWebsiteDataStore for Agent Automation Previews (wiped on close). */
WKWebsiteDataStore *n8gnullAgentPreviewDataStore(void);

/** Returns YES if `tabId` belongs to an ephemeral agent-controlled preview session. */
BOOL n8gnullIsAgentPreviewTabId(NSString *_Nullable tabId);

/** Allowlists storage filenames accessible from the renderer bridge (prevents vault.key / attach-secret reads). */
NSString *_Nullable n8gnullAllowedStorageFilename(NSString *_Nullable rawFilename);

/** Confines artifact paths strictly inside `<homeDir>/preview-artifacts/` (blocks arbitrary file read/reveal). */
NSString *_Nullable n8gnullConfinedArtifactPath(NSString *homeDir, NSString *_Nullable rawPath);

/** Returns YES iff `url` is a safe embedded subframe URL (app origin, its blobs, or local blank/srcdoc frames). */
BOOL n8gnullIsAppSubframeURL(NSURL *_Nullable url, NSURL *_Nullable target);

/** Pure monochrome window ground (#000000 Dark / #FFFFFF Light). */
NSColor *n8gnullBackgroundColorForAppearance(NSAppearance *_Nullable appearance);

/** Applies shadowless pure-ground window chrome for monochrome mode, or native window chrome for non-default themes. */
void n8gnullApplyWindowThemeChrome(NSWindow *window,
                                   NSString *_Nullable explicitTheme,
                                   BOOL monochrome);

/** Applies pure monochrome window chrome (`hasShadow = NO`, pure #000000/#FFFFFF ground). */
void n8gnullApplyMonochromeWindowChrome(NSWindow *window, NSString *_Nullable explicitTheme);

/** Resolves default n8gnull home directory: N8GNULL_HOME -> ~/.n8gnull (never adopts ambient T3CODE_HOME). */
NSString *_Nullable n8gnullResolveHomeDir(void);

/** Returns a private, append-only desktop log descriptor owned by the caller, or -1. */
int n8gnullOpenDesktopLog(NSString *homeDir, NSString *name);

/**
 * Attempts warm attach-or-spawn against an already-running daemon in `homeDir`.
 * Validates owner-only `0600` non-symlink `<homeDir>/userdata/desktop-attach-secret`,
 * PID match against `<homeDir>/userdata/server-runtime.json`, live PID (`kill(pid, 0)`),
 * and loopback health probe.
 */
typedef NS_ENUM(NSInteger, N3AttachState) {
  N3AttachAbsent,
  N3AttachUnavailable,
  N3AttachReady,
};

N3AttachState n8gnullTryWarmAttach(NSString *homeDir,
                          uint16_t *outPort,
                          NSString *_Nullable *_Nonnull outSigningSeed);

/** Runs self-tests for all n8gnull native hardening primitives (invoked by `--self-test`). */
BOOL n8gnullRunHardeningSelfTest(void);

NS_ASSUME_NONNULL_END
