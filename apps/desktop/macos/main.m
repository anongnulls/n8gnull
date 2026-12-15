/* n8gnull Native macOS Desktop Shell (scriptc core.host.lib.a + Cocoa + WKWebView).
 *
 * Zero-egress, pure monochrome native macOS binary supervising
 * the locked-down Node 26 n8gnull-server helper (`--bootstrap-fd 0 --ready-fd 3`)
 * with 3-way WKWebsiteDataStore isolation and WKContentRuleList loopback firewall. */

#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <Security/Security.h>
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>
#import <arpa/inet.h>
#import <errno.h>
#import <fcntl.h>
#import <netinet/in.h>
#import <signal.h>
#import <spawn.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>
#import <sys/socket.h>
#import <sys/wait.h>
#import <unistd.h>

extern char **environ;

#import "n8gnull-hardening.h"
#import "n8gnull-popouts.h"
#import <CommonCrypto/CommonHMAC.h>
#import <CommonCrypto/CommonDigest.h>
#import "core_abi.h"

static void on_core_panic(void *ctx, const uint8_t *msg, size_t len, uint64_t addr) {
  (void)ctx;
  (void)addr;
  fprintf(stderr, "[n8gnull desktop core panic] %.*s\n", (int)len, (const char *)msg);
  exit(1);
}

static NSString *copyCoreString(const uint8_t *ptr, size_t len) {
  NSString *str = [[NSString alloc] initWithBytes:ptr length:len encoding:NSUTF8StringEncoding];
  core_reset_results();
  return str ?: @"";
}

static NSString *generateHexToken(size_t numBytes) {
  uint8_t buf[64];
  if (!numBytes || numBytes > sizeof(buf)) return nil;
  size_t count = numBytes;
  if (SecRandomCopyBytes(kSecRandomDefault, count, buf) != errSecSuccess) {
    return nil;
  }
  NSMutableString *hex = [NSMutableString stringWithCapacity:count * 2];
  for (size_t i = 0; i < count; i++) {
    [hex appendFormat:@"%02x", buf[i]];
  }
  memset_s(buf, sizeof(buf), 0, sizeof(buf));
  return hex;
}

// Shared servers accept a single-use ticket, never the owner's signing key.
static NSString *attachTicket(NSString *seed) {
  NSString *salt = generateHexToken(12);
  if (!salt) return nil;
  NSString *nonce = [NSString stringWithFormat:@"%08x%@", (uint32_t)NSDate.date.timeIntervalSince1970, salt];
  NSData *message = [[@"desktop-attach:" stringByAppendingString:nonce] dataUsingEncoding:NSUTF8StringEncoding];
  NSData *key = [seed dataUsingEncoding:NSUTF8StringEncoding];
  uint8_t digest[CC_SHA256_DIGEST_LENGTH];
  CCHmac(kCCHmacAlgSHA256, key.bytes, key.length, message.bytes, message.length, digest);
  NSMutableString *ticket = [NSMutableString stringWithFormat:@"attach.%@.", nonce];
  for (size_t i = 0; i < sizeof(digest); i++) [ticket appendFormat:@"%02x", digest[i]];
  memset_s(digest, sizeof(digest), 0, sizeof(digest));
  return ticket;
}

static uint16_t pickFreeLoopbackPort(void) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return 0;
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  uint16_t port = 0;
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
    socklen_t len = sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &len) == 0) {
      port = ntohs(addr.sin_port);
    }
  }
  close(fd);
  return port;
}

static NSDictionary *loadRuntimeHints(void) {
  NSString *resPath = [[NSBundle mainBundle] resourcePath];
  if (resPath.length == 0) return @{};
  NSString *hintsPath = [resPath stringByAppendingPathComponent:@"runtime-paths.json"];
  NSData *data = [NSData dataWithContentsOfFile:hintsPath];
  if (!data) return @{};
  id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [obj isKindOfClass:[NSDictionary class]] ? (NSDictionary *)obj : @{};
}

static NSString *resolveNodeBinary(NSDictionary *hints) {
  NSFileManager *fm = [NSFileManager defaultManager];
  const char *envNode = getenv("N8GNULL_NODE_BIN");
  NSMutableArray<NSString *> *candidates = [NSMutableArray array];
  if (envNode && envNode[0]) [candidates addObject:[NSString stringWithUTF8String:envNode]];
  NSString *hintNode = hints[@"nodePath"];
  if ([hintNode isKindOfClass:[NSString class]] && hintNode.length > 0) {
    [candidates addObject:hintNode];
  }
  [candidates addObject:@"/opt/homebrew/bin/node"];
  [candidates addObject:@"/usr/local/bin/node"];
  [candidates addObject:@"/usr/bin/node"];

  for (NSString *c in candidates) {
    if (c.length > 0 && [fm isExecutableFileAtPath:c]) return c;
  }
  return @"/usr/bin/env";
}

static NSString *resolveServerEntry(NSDictionary *hints) {
  NSFileManager *fm = [NSFileManager defaultManager];
  const char *envEntry = getenv("N8GNULL_SERVER_ENTRY");
  NSMutableArray<NSString *> *candidates = [NSMutableArray array];
  if (envEntry && envEntry[0]) [candidates addObject:[NSString stringWithUTF8String:envEntry]];
  NSString *resPath = [[NSBundle mainBundle] resourcePath];
  if (resPath.length > 0) {
    [candidates addObject:[resPath stringByAppendingPathComponent:@"server/bin.mjs"]];
  }
  NSString *hintEntry = hints[@"serverEntry"];
  if ([hintEntry isKindOfClass:[NSString class]] && hintEntry.length > 0) {
    [candidates addObject:hintEntry];
  }
  NSString *execDir = [[[NSBundle mainBundle] executablePath] stringByDeletingLastPathComponent];
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"../../../../server/dist/bin.mjs"]
                            stringByStandardizingPath]];
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"../../server/dist/bin.mjs"]
                            stringByStandardizingPath]];

  for (NSString *c in candidates) {
    if (c.length > 0 && [fm fileExistsAtPath:c]) return c;
  }
  return @"";
}

static NSString *augmentedPathForChild(NSString *nodeBin) {
  NSString *existing = [NSProcessInfo processInfo].environment[@"PATH"] ?: @"/usr/bin:/bin:/usr/sbin:/sbin";
  NSMutableArray<NSString *> *parts = [NSMutableArray array];
  if (nodeBin.length > 0 && ![nodeBin isEqualToString:@"/usr/bin/env"]) {
    [parts addObject:[nodeBin stringByDeletingLastPathComponent]];
  }
  [parts addObject:@"/opt/homebrew/bin"];
  [parts addObject:@"/usr/local/bin"];
  [parts addObject:existing];
  return [parts componentsJoinedByString:@":"];
}

static NSString *loadPreviewGuestScript(NSDictionary *hints) {
  NSFileManager *fm = [NSFileManager defaultManager];
  NSMutableArray<NSString *> *candidates = [NSMutableArray array];
  NSString *resPath = [[NSBundle mainBundle] resourcePath];
  if (resPath.length > 0) {
    [candidates addObject:[resPath stringByAppendingPathComponent:@"preview-guest.js"]];
  }
  NSString *repoRoot = hints[@"repoRoot"];
  if ([repoRoot isKindOfClass:[NSString class]] && repoRoot.length > 0) {
    [candidates addObject:[repoRoot stringByAppendingPathComponent:@"apps/desktop/dist/preview-guest.js"]];
  }
  NSString *execDir = [[[NSBundle mainBundle] executablePath] stringByDeletingLastPathComponent];
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"preview-guest.js"] stringByStandardizingPath]];
  [candidates addObject:[[execDir stringByAppendingPathComponent:@"../../../preview-guest.js"] stringByStandardizingPath]];

  for (NSString *c in candidates) {
    if (c.length > 0 && [fm fileExistsAtPath:c]) {
      NSString *src = [NSString stringWithContentsOfFile:c encoding:NSUTF8StringEncoding error:nil];
      if (src.length > 0) return src;
    }
  }
  return nil;
}

static NSData *pngDataFlattenedOntoWhite(NSImage *image, NSUInteger *outW, NSUInteger *outH) {
  if (!image) return nil;
  CGImageRef cgImg = [image CGImageForProposedRect:NULL context:nil hints:nil];
  if (!cgImg) return nil;
  size_t w = CGImageGetWidth(cgImg);
  size_t h = CGImageGetHeight(cgImg);
  if (w == 0 || h == 0) return nil;

  CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
  CGContextRef ctx = CGBitmapContextCreate(
      NULL, w, h, 8, w * 4, cs,
      kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
  CGColorSpaceRelease(cs);
  if (!ctx) return nil;

  CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, 1.0);
  CGContextFillRect(ctx, CGRectMake(0, 0, (CGFloat)w, (CGFloat)h));
  CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)w, (CGFloat)h), cgImg);
  CGImageRef flat = CGBitmapContextCreateImage(ctx);
  CGContextRelease(ctx);
  if (!flat) return nil;

  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:flat];
  CGImageRelease(flat);
  if (outW) *outW = (NSUInteger)w;
  if (outH) *outH = (NSUInteger)h;
  return [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

/* ── Child WKWebView Container Record ───────────────────────────────────── */

@interface ChildWebViewRecord : NSObject
@property (strong) NSView *container;
@property (strong) WKWebView *webView;
@property (assign) BOOL audioMuted;
@end

@implementation ChildWebViewRecord
@end

/* ── Main WebView Subclass (captures last mouseDown for native drag) ────── */

@interface T3WebView : WKWebView
@property (strong) NSEvent *lastMouseDownEvent;
@end

@implementation T3WebView
- (void)mouseDown:(NSEvent *)event {
  self.lastMouseDownEvent = event;
  [super mouseDown:event];
}
@end

/* ── Main App Delegate ──────────────────────────────────────────────────── */

@interface T3DesktopDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate, NSURLSessionTaskDelegate>
@property (strong) NSWindow *window;
@property (strong) T3WebView *webView;
@property (strong) N3ThreadPopouts *popouts;
@property (strong) NSMutableArray<void (^)(NSString *)> *tokenWaiters;
@property (strong) NSDate *bearerExpires;
@property (strong) NSURLSession *localSession;
@property (strong) NSMutableDictionary<NSString *, ChildWebViewRecord *> *childWebViews;
@property (strong) NSMutableDictionary<NSString *, NSNumber *> *pendingPickReqIds;
@property (strong) NSMutableDictionary<NSString *, NSNumber *> *annotationSendEnabled;
@property (strong) NSMutableDictionary<NSString *, NSString *> *artifactPaths;
@property (strong) NSMutableDictionary<NSString *, NSNumber *> *findOrdinals;
@property (copy) NSDictionary *annotationTheme;
@property (copy) NSString *previewGuestScript;
@property (assign) NSInteger pointerSeq;
@property (assign) pid_t serverPid;
@property (strong) dispatch_source_t readyReadSource;
@property (strong) dispatch_source_t serverExitSource;
@property (assign) BOOL attachedToExistingServer;
@property (assign) BOOL serverReady;
@property (assign) BOOL terminating;
@property (assign) BOOL loopbackRuleListInstalled;
@property (assign) BOOL mainUrlLoaded;
@property (copy) NSURL *pendingTargetUrl;
@property (assign) uint16_t serverPort;
@property (assign) BOOL isFullscreen;
@property (copy) NSString *bootstrapToken;
@property (copy) NSString *bearerAccessToken;
@property (copy) NSString *t3HomeDir;
@property (copy) NSString *explicitTheme;
@property (assign) BOOL monochromeChrome;
@property (strong) NSMutableArray<NSString *> *pendingDeepLinks;
@property (assign) BOOL webLinksReady;
@property (assign) BOOL observingAppearance;
@end

@implementation T3DesktopDelegate

- (void)hostLog:(NSString *)msg {
  fprintf(stderr, "[n8gnull-desktop] %s\n", msg.UTF8String);
  fflush(stderr);
  if (self.t3HomeDir.length == 0) return;
  NSString *logPath = [self.t3HomeDir stringByAppendingPathComponent:@"desktop-host.log"];
  NSString *line = [NSString stringWithFormat:@"%@\n", msg];
  if (![[NSFileManager defaultManager] fileExistsAtPath:logPath]) {
    [[NSFileManager defaultManager] createFileAtPath:logPath contents:nil attributes:@{NSFilePosixPermissions: @0600}];
  }
  NSFileHandle *fh = [NSFileHandle fileHandleForWritingAtPath:logPath];
  [fh seekToEndOfFile];
  [fh writeData:[line dataUsingEncoding:NSUTF8StringEncoding]];
  [fh closeFile];
}

- (void)setupMainMenu {
  NSMenu *mainMenu = [[NSMenu alloc] init];

  // App menu
  NSMenuItem *appMenuItem = [[NSMenuItem alloc] init];
  NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"n8gnull"];
  [appMenu addItemWithTitle:@"About n8gnull"
                     action:@selector(orderFrontStandardAboutPanel:)
              keyEquivalent:@""];
  [appMenu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *settingsItem = [appMenu addItemWithTitle:@"Settings…"
                                                action:@selector(openSettings:)
                                         keyEquivalent:@","];
  settingsItem.target = self;
  [appMenu addItem:[NSMenuItem separatorItem]];
  [appMenu addItemWithTitle:@"Hide n8gnull" action:@selector(hide:) keyEquivalent:@"h"];
  NSMenuItem *hideOthers = [appMenu addItemWithTitle:@"Hide Others"
                                              action:@selector(hideOtherApplications:)
                                       keyEquivalent:@"h"];
  hideOthers.keyEquivalentModifierMask = NSEventModifierFlagOption | NSEventModifierFlagCommand;
  [appMenu addItemWithTitle:@"Show All" action:@selector(unhideAllApplications:) keyEquivalent:@""];
  [appMenu addItem:[NSMenuItem separatorItem]];
  [appMenu addItemWithTitle:@"Quit n8gnull" action:@selector(terminate:) keyEquivalent:@"q"];
  appMenuItem.submenu = appMenu;
  [mainMenu addItem:appMenuItem];

  // Edit menu (enables Cmd+C/V/X/A/Z inside WKWebView)
  NSMenuItem *editMenuItem = [[NSMenuItem alloc] init];
  NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"Edit"];
  [editMenu addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
  NSMenuItem *redo = [editMenu addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"z"];
  redo.keyEquivalentModifierMask = NSEventModifierFlagShift | NSEventModifierFlagCommand;
  [editMenu addItem:[NSMenuItem separatorItem]];
  [editMenu addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
  [editMenu addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
  [editMenu addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
  [editMenu addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
  editMenuItem.submenu = editMenu;
  [mainMenu addItem:editMenuItem];

  // View menu
  NSMenuItem *viewMenuItem = [[NSMenuItem alloc] init];
  NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:@"View"];
  NSMenuItem *reloadItem = [viewMenu addItemWithTitle:@"Reload"
                                               action:@selector(reloadWebView:)
                                        keyEquivalent:@"r"];
  reloadItem.target = self;
  NSMenuItem *zoomInItem = [viewMenu addItemWithTitle:@"Zoom In"
                                               action:@selector(zoomInWebView:)
                                        keyEquivalent:@"+"];
  zoomInItem.target = self;
  NSMenuItem *zoomOutItem = [viewMenu addItemWithTitle:@"Zoom Out"
                                                action:@selector(zoomOutWebView:)
                                         keyEquivalent:@"-"];
  zoomOutItem.target = self;
  NSMenuItem *zoomResetItem = [viewMenu addItemWithTitle:@"Actual Size"
                                                  action:@selector(resetZoomWebView:)
                                           keyEquivalent:@"0"];
  zoomResetItem.target = self;
  [viewMenu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *fullScreen = [viewMenu addItemWithTitle:@"Toggle Full Screen"
                                               action:@selector(toggleFullScreen:)
                                        keyEquivalent:@"f"];
  fullScreen.keyEquivalentModifierMask = NSEventModifierFlagControl | NSEventModifierFlagCommand;
  viewMenuItem.submenu = viewMenu;
  [mainMenu addItem:viewMenuItem];

  // Window menu
  NSMenuItem *winMenuItem = [[NSMenuItem alloc] init];
  NSMenu *winMenu = [[NSMenu alloc] initWithTitle:@"Window"];
  [winMenu addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
  [winMenu addItemWithTitle:@"Zoom" action:@selector(performZoom:) keyEquivalent:@""];
  [winMenu addItemWithTitle:@"Close" action:@selector(performClose:) keyEquivalent:@"w"];
  winMenuItem.submenu = winMenu;
  [mainMenu addItem:winMenuItem];

  [NSApp setMainMenu:mainMenu];
}

- (void)syncMacosWindowButtons {
  if (!self.window || self.isFullscreen) return;
  NSButton *closeBtn = [self.window standardWindowButton:NSWindowCloseButton];
  NSButton *miniBtn = [self.window standardWindowButton:NSWindowMiniaturizeButton];
  NSButton *zoomBtn = [self.window standardWindowButton:NSWindowZoomButton];
  if (!closeBtn || !miniBtn || !zoomBtn) return;

  NSView *titlebarView = closeBtn.superview;
  if (!titlebarView) return;

  // Match Electron DesktopWindow.ts: x=16, centered in --workspace-topbar-height (52px * zoom)
  CGFloat zoom = self.webView ? self.webView.pageZoom : 1.0;
  CGFloat topbarH = 52.0 * zoom;
  CGFloat btnH = closeBtn.frame.size.height;
  CGFloat btnW = closeBtn.frame.size.width;
  CGFloat gap = 6.0;
  CGFloat leftX = 16.0;
  CGFloat topY = round((topbarH - btnH) / 2.0);
  CGFloat superH = titlebarView.bounds.size.height;
  CGFloat originY = titlebarView.isFlipped ? topY : (superH - topY - btnH);

  [closeBtn setFrameOrigin:NSMakePoint(leftX, originY)];
  [miniBtn setFrameOrigin:NSMakePoint(leftX + (btnW + gap), originY)];
  [zoomBtn setFrameOrigin:NSMakePoint(leftX + 2.0 * (btnW + gap), originY)];
}

- (void)windowDidResize:(NSNotification *)notification {
  (void)notification;
  [self syncMacosWindowButtons];
}

- (void)windowDidBecomeKey:(NSNotification *)notification {
  (void)notification;
  n8gnullApplyWindowThemeChrome(self.window, self.explicitTheme, self.monochromeChrome);
  [self.popouts applyTheme:self.explicitTheme monochrome:self.monochromeChrome];
  [self.webView evaluateJavaScript:@"document.documentElement.dataset.windowFocused='1';"
                 completionHandler:nil];
}

- (void)windowDidResignKey:(NSNotification *)notification {
  (void)notification;
  [self.webView evaluateJavaScript:@"document.documentElement.dataset.windowFocused='0';"
                 completionHandler:nil];
}

- (void)windowDidEnterFullScreen:(NSNotification *)notification {
  (void)notification;
  self.isFullscreen = YES;
  [self emitEvent:@"window:fullscreen" data:@{ @"fullscreen": @YES }];
}

- (void)windowDidExitFullScreen:(NSNotification *)notification {
  (void)notification;
  self.isFullscreen = NO;
  [self syncMacosWindowButtons];
  [self emitEvent:@"window:fullscreen" data:@{ @"fullscreen": @NO }];
}

- (void)openSettings:(id)sender {
  (void)sender;
  if (self.window) {
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
  }
  [self emitEvent:@"menu:action" data:@{ @"action": @"open-settings" }];
}

- (void)reloadWebView:(id)sender {
  (void)sender;
  [self.webView reload];
}

- (void)zoomInWebView:(id)sender {
  (void)sender;
  self.webView.pageZoom = MIN(3.0, self.webView.pageZoom + 0.1);
  [self syncMacosWindowButtons];
}

- (void)zoomOutWebView:(id)sender {
  (void)sender;
  self.webView.pageZoom = MAX(0.5, self.webView.pageZoom - 0.1);
  [self syncMacosWindowButtons];
}

- (void)resetZoomWebView:(id)sender {
  (void)sender;
  self.webView.pageZoom = 1.0;
  [self syncMacosWindowButtons];
}

- (void)showMainShellErrorTitle:(NSString *)title body:(NSString *)body {
  NSString *errHtml = [NSString stringWithFormat:
      @"<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='color-scheme' content='light dark'>"
       "<style>:root{--ground:#ffffff;--ink:#141414;--fg-strong:#000000;}"
       "@media(prefers-color-scheme:dark){:root{--ground:#000000;--ink:#ebebeb;--fg-strong:#ffffff;}}"
       "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;"
       "background:var(--ground);color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,sans-serif;}"
       "main{max-width:480px;padding:32px;}h1{margin:0 0 12px;font-size:16px;color:var(--fg-strong);}"
       ".status{display:grid;place-items:center;width:40px;height:40px;border-radius:20px;margin-bottom:20px;"
       "font-size:20px;font-weight:600;-webkit-user-select:none;user-select:none;}"
       ".status,::selection{background:var(--fg-strong);color:var(--ground);}"
       "code{font-family:ui-monospace,SFMono-Regular,monospace;}"
       "</style></head><body><main><div aria-hidden='true' class='status'>!</div>"
       "<h1>%@</h1><p>%@</p></main></body></html>",
      title, body];
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.webView loadHTMLString:errHtml baseURL:nil];
  });
}

- (void)loadMainShellIfReady {
  if (self.mainUrlLoaded || self.terminating) return;
  if (!self.loopbackRuleListInstalled) return;
  if (!self.serverReady) return;
  NSURL *targetUrl = self.pendingTargetUrl;
  if (!targetUrl) return;
  self.mainUrlLoaded = YES;
  if (n8gnullIsAppOrigin(targetUrl, self.pendingTargetUrl)) {
    [self hostLog:@"Opening local workspace."];
    [self.webView loadRequest:[NSURLRequest requestWithURL:targetUrl]];
  } else {
    [self hostLog:@"Blocked non-local workspace."];
  }
}

- (BOOL)launchServerAsync {
  // Reuse a compatible owner and leave independent processes alone on quit.
  uint16_t attachedPort = 0;
  NSString *attachedSecret = nil;
  N3AttachState attach = n8gnullTryWarmAttach(self.t3HomeDir, &attachedPort, &attachedSecret);
  if (attach == N3AttachUnavailable) {
    [self hostLog:@"A local server owns this profile but cannot accept a desktop connection."];
    return NO;
  }
  if (attach == N3AttachReady) {
    self.serverPort = attachedPort;
    self.bootstrapToken = attachedSecret;
    self.attachedToExistingServer = YES;
    self.serverReady = YES;
    [self hostLog:[NSString stringWithFormat:@"attached to warm n8gnull server on 127.0.0.1:%u",
                                             attachedPort]];
    [self requestBearerToken:nil];
    return YES;
  }

  NSDictionary *hints = loadRuntimeHints();
  NSFileManager *fm = [NSFileManager defaultManager];
  NSString *bundlePath = [[NSBundle mainBundle] bundlePath];
  NSString *bundledServerHelper = [bundlePath stringByAppendingPathComponent:@"Contents/Helpers/n8gnull-server"];
  NSString *bundledServerEntry = [bundlePath stringByAppendingPathComponent:@"Contents/Resources/server/bin.mjs"];
  const char *forceNodeEnv = getenv("N8GNULL_USE_NODE_SERVER");
  BOOL hasDevHints = (hints.count > 0);
  BOOL forceNode = hasDevHints && (forceNodeEnv && strcmp(forceNodeEnv, "1") == 0);
  BOOL useBundledHelper =
      !forceNode &&
      [fm isExecutableFileAtPath:bundledServerHelper] &&
      [fm fileExistsAtPath:bundledServerEntry];

  NSString *serverEntry = useBundledHelper ? bundledServerEntry : resolveServerEntry(hints);
  if (serverEntry.length == 0) {
    fprintf(stderr, "[n8gnull-desktop] could not locate apps/server/dist/bin.mjs\n");
    return NO;
  }
  NSString *nodeBin = useBundledHelper ? bundledServerHelper : resolveNodeBinary(hints);
  NSString *repoRoot = hints[@"repoRoot"];
  if (![repoRoot isKindOfClass:[NSString class]] || repoRoot.length == 0 || ![fm fileExistsAtPath:repoRoot]) {
    const char *envRoot = getenv("N8GNULL_REPO_ROOT");
    repoRoot = (envRoot && envRoot[0]) ? [NSString stringWithUTF8String:envRoot] : self.t3HomeDir;
  }

  const char *envPort = getenv("N8GNULL_PORT");
  long parsedPort = (envPort && envPort[0]) ? strtol(envPort, NULL, 10) : 0;
  self.serverPort = (parsedPort > 0 && parsedPort <= 65535)
                        ? (uint16_t)parsedPort
                        : pickFreeLoopbackPort();
  // Ephemeral 64-byte random bootstrap secret
  self.bootstrapToken = generateHexToken(64);
  if (!self.serverPort || self.bootstrapToken.length != 128) return NO;

  // Build exact DesktopBackendBootstrap JSON via our 100% static scriptc core
  NSData *hostData = [@"127.0.0.1" dataUsingEncoding:NSUTF8StringEncoding];
  NSData *homeData = [self.t3HomeDir dataUsingEncoding:NSUTF8StringEncoding];
  NSData *tokData = [self.bootstrapToken dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *outPtr = NULL;
  size_t outLen = 0;
  core_build_backend_bootstrap_json(
      (double)self.serverPort,
      (const uint8_t *)hostData.bytes, hostData.length,
      (const uint8_t *)homeData.bytes, homeData.length,
      (const uint8_t *)tokData.bytes, tokData.length,
      &outPtr, &outLen);
  NSString *bootstrapJson = copyCoreString(outPtr, outLen);

  // Record chosen port in static core state
  NSString *portAction = [NSString stringWithFormat:@"{\"kind\":\"server.set_port\",\"port\":%u}", self.serverPort];
  NSData *portActionData = [portAction dataUsingEncoding:NSUTF8StringEncoding];
  core_dispatch_json((const uint8_t *)portActionData.bytes, portActionData.length, &outPtr, &outLen);
  core_reset_results();

  NSMutableDictionary<NSString *, NSString *> *env =
      [[[NSProcessInfo processInfo] environment] mutableCopy];
  for (NSString *key in env.allKeys) {
    if ([key hasPrefix:@"T3CODE_"] || [key hasPrefix:@"N3CODE_"] || [key hasPrefix:@"N3_"]) {
      [env removeObjectForKey:key];
    }
  }
  env[@"PATH"] = augmentedPathForChild(nodeBin);
  env[@"N8GNULL_HOME"] = self.t3HomeDir;
  env[@"N8GNULL_MODE"] = @"desktop";
  env[@"N8GNULL_TAILSCALE_SERVE"] = @"false";
  [env removeObjectForKey:@"VITE_DEV_SERVER_URL"];
  env[@"N8GNULL_PORT"] = [NSString stringWithFormat:@"%u", self.serverPort];
  env[@"N8GNULL_HOST"] = @"127.0.0.1";
  if (env[@"N8GNULL_DISABLE_BROWSER_IMPORT"] == nil) {
    env[@"N8GNULL_DISABLE_BROWSER_IMPORT"] = @"1";
  }
  {
    NSString *compileCacheDir = [self.t3HomeDir stringByAppendingPathComponent:@"compile-cache"];
    [fm createDirectoryAtPath:compileCacheDir
        withIntermediateDirectories:YES
                         attributes:@{ NSFilePosixPermissions: @(0700) }
                              error:nil];
    env[@"NODE_COMPILE_CACHE"] = compileCacheDir;
  }
  [env removeObjectForKey:@"PORT"];
  [env removeObjectForKey:@"ELECTRON_RUN_AS_NODE"];
  [env removeObjectForKey:@"NODE_OPTIONS"];
  [env removeObjectForKey:@"NODE_USE_ENV_PROXY"];
  [env removeObjectForKey:@"HTTP_PROXY"];
  [env removeObjectForKey:@"HTTPS_PROXY"];
  [env removeObjectForKey:@"ALL_PROXY"];
  [env removeObjectForKey:@"http_proxy"];
  [env removeObjectForKey:@"https_proxy"];
  [env removeObjectForKey:@"all_proxy"];

  NSArray<NSString *> *spawnArgs = nil;
  if (useBundledHelper) {
    spawnArgs = @[ nodeBin, @"--bootstrap-fd", @"0", @"--ready-fd", @"3" ];
  } else if ([nodeBin isEqualToString:@"/usr/bin/env"]) {
    spawnArgs = @[ nodeBin, @"node", serverEntry, @"--bootstrap-fd", @"0", @"--ready-fd", @"3" ];
  } else {
    spawnArgs = @[ nodeBin, serverEntry, @"--bootstrap-fd", @"0", @"--ready-fd", @"3" ];
  }

  int stdinFds[2] = { -1, -1 };
  int readyFds[2] = { -1, -1 };
  if (pipe(stdinFds) != 0 || pipe(readyFds) != 0) {
    if (stdinFds[0] >= 0) close(stdinFds[0]);
    if (stdinFds[1] >= 0) close(stdinFds[1]);
    if (readyFds[0] >= 0) close(readyFds[0]);
    if (readyFds[1] >= 0) close(readyFds[1]);
    fprintf(stderr, "[n8gnull-desktop] failed to create bootstrap/ready pipes\n");
    return NO;
  }

  NSString *logPath = [self.t3HomeDir stringByAppendingPathComponent:@"desktop-server.log"];
  if (![fm fileExistsAtPath:logPath]) {
    [fm createFileAtPath:logPath contents:nil attributes:@{ NSFilePosixPermissions: @(0600) }];
  }
  int logFd = open(logPath.UTF8String, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (logFd < 0) {
    logFd = open("/dev/null", O_WRONLY | O_CLOEXEC);
  }

  // Lift child source FDs >= 10 so dup2 onto 0, 1, 2, 3 never collides.
  int srcIn = fcntl(stdinFds[0], F_DUPFD_CLOEXEC, 10);
  int srcLog = fcntl(logFd, F_DUPFD_CLOEXEC, 10);
  int srcReady = fcntl(readyFds[1], F_DUPFD_CLOEXEC, 10);
  close(stdinFds[0]);
  close(readyFds[1]);
  if (logFd >= 0) close(logFd);

  if (srcIn < 0 || srcLog < 0 || srcReady < 0) {
    if (srcIn >= 0) close(srcIn);
    if (srcLog >= 0) close(srcLog);
    if (srcReady >= 0) close(srcReady);
    close(stdinFds[1]);
    close(readyFds[0]);
    return NO;
  }

  NSString *workDir = useBundledHelper ? self.t3HomeDir : repoRoot;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, srcIn, STDIN_FILENO);
  posix_spawn_file_actions_adddup2(&fa, srcLog, STDOUT_FILENO);
  posix_spawn_file_actions_adddup2(&fa, srcLog, STDERR_FILENO);
  posix_spawn_file_actions_adddup2(&fa, srcReady, 3);
  posix_spawn_file_actions_addchdir_np(&fa, workDir.UTF8String);

  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT);

  NSUInteger argcCount = spawnArgs.count;
  char **cArgv = (char **)calloc(argcCount + 1, sizeof(char *));
  for (NSUInteger i = 0; i < argcCount; i++) {
    cArgv[i] = strdup(spawnArgs[i].UTF8String);
  }
  cArgv[argcCount] = NULL;

  NSArray<NSString *> *envKeys = [env allKeys];
  char **cEnvp = (char **)calloc(envKeys.count + 1, sizeof(char *));
  for (NSUInteger i = 0; i < envKeys.count; i++) {
    NSString *k = envKeys[i];
    NSString *pair = [NSString stringWithFormat:@"%@=%@", k, env[k] ?: @""];
    cEnvp[i] = strdup(pair.UTF8String);
  }
  cEnvp[envKeys.count] = NULL;

  pid_t childPid = 0;
  int spawnRc = posix_spawn(&childPid, nodeBin.UTF8String, &fa, &attr, cArgv, cEnvp);

  posix_spawn_file_actions_destroy(&fa);
  posix_spawnattr_destroy(&attr);
  for (NSUInteger i = 0; i < argcCount; i++) free(cArgv[i]);
  free(cArgv);
  for (NSUInteger i = 0; i < envKeys.count; i++) free(cEnvp[i]);
  free(cEnvp);
  close(srcIn);
  close(srcLog);
  close(srcReady);

  if (spawnRc != 0 || childPid <= 0) {
    close(stdinFds[1]);
    close(readyFds[0]);
    fprintf(stderr, "[n8gnull-desktop] failed to launch real server: %s\n", strerror(spawnRc));
    return NO;
  }

  self.serverPid = childPid;
  [self hostLog:[NSString stringWithFormat:@"spawned server pid=%d on port=%u (awaiting --ready-fd 3)",
                                           childPid, self.serverPort]];

  // Deliver one-time DesktopBackendBootstrap JSON envelope on fd 0 (stdin) and close EOF
  NSString *line = [bootstrapJson stringByAppendingString:@"\n"];
  NSData *lineData = [line dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *bytes = (const uint8_t *)lineData.bytes;
  fcntl(stdinFds[1], F_SETNOSIGPIPE, 1);
  size_t remaining = lineData.length;
  while (remaining > 0) {
    ssize_t written = write(stdinFds[1], bytes, remaining);
    if (written <= 0) {
      if (errno == EINTR) continue;
      fprintf(stderr, "[n8gnull-desktop] bootstrap write error: %s\n", strerror(errno));
      break;
    }
    bytes += written;
    remaining -= (size_t)written;
  }
  close(stdinFds[1]);

  // Event-driven readiness watch on readyFds[0] via dispatch source
  int readyReadFd = readyFds[0];
  fcntl(readyReadFd, F_SETFL, O_NONBLOCK);
  dispatch_source_t readSrc = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_READ,
      (uintptr_t)readyReadFd,
      0,
      dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
  self.readyReadSource = readSrc;

  __weak typeof(self) weakSelf = self;
  dispatch_source_set_event_handler(readSrc, ^{
    typeof(self) strongSelf = weakSelf;
    if (!strongSelf) {
      dispatch_source_cancel(readSrc);
      return;
    }
    char buf[256];
    ssize_t n = read(readyReadFd, buf, sizeof(buf) - 1);
    if (n > 0) {
      buf[n] = '\0';
      dispatch_source_cancel(readSrc);
      [strongSelf hostLog:[NSString stringWithFormat:@"server signaled ready via --ready-fd (%zd bytes)", n]];
      NSData *reply = [NSData dataWithBytes:buf length:(NSUInteger)n];
      id signal = [NSJSONSerialization JSONObjectWithData:reply options:0 error:NULL];
      dispatch_async(dispatch_get_main_queue(), ^{
        strongSelf.readyReadSource = nil;
        if (![signal isKindOfClass:NSDictionary.class] || ![signal[@"ready"] isEqual:@YES] ||
            ![signal[@"port"] isEqual:@(strongSelf.serverPort)] || strongSelf.serverPid != childPid) {
          [strongSelf showMainShellErrorTitle:@"Local server unavailable"
                                       body:@"The local server did not confirm its listening port."];
          return;
        }
        [strongSelf requestBearerToken:nil];
        strongSelf.serverReady = YES;
        [strongSelf loadMainShellIfReady];
      });
    } else if (n == 0) {
      // EOF before readiness byte
      dispatch_source_cancel(readSrc);
    } else if (errno != EAGAIN && errno != EWOULDBLOCK) {
      dispatch_source_cancel(readSrc);
    }
  });
  dispatch_source_set_cancel_handler(readSrc, ^{
    close(readyReadFd);
  });
  dispatch_resume(readSrc);

  // Monitor child exit so premature failure shows an instant error screen
  dispatch_source_t exitSrc = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_PROC,
      (uintptr_t)childPid,
      DISPATCH_PROC_EXIT,
      dispatch_get_main_queue());
  self.serverExitSource = exitSrc;
  dispatch_source_set_event_handler(exitSrc, ^{
    typeof(self) strongSelf = weakSelf;
    int status = 0;
    while (waitpid(childPid, &status, 0) < 0 && errno == EINTR) {}
    dispatch_source_cancel(exitSrc);
    if (!strongSelf) return;
    strongSelf.serverExitSource = nil;
    if (strongSelf.serverPid == childPid) {
      strongSelf.serverPid = 0;
    }
    strongSelf.serverReady = NO;
    strongSelf.bootstrapToken = nil;
    strongSelf.bearerAccessToken = nil;
    if (strongSelf.terminating) {
      [NSApp replyToApplicationShouldTerminate:YES];
    } else {
      int code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
      [strongSelf hostLog:[NSString stringWithFormat:@"server exited prematurely (code %d)", code]];
      [strongSelf showMainShellErrorTitle:@"Local server stopped"
                                     body:[NSString stringWithFormat:@"Local server exited with status %d. Reopen the app to restart it.", code]];
    }
  });
  dispatch_resume(exitSrc);

  return YES;
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completionHandler {
  completionHandler(nil);
}

// Main-queue single flight: a renderer request during recovery joins the in-flight
// exchange. No semaphore or network wait ever blocks the window's event loop.
- (void)requestBearerToken:(void (^)(NSString *))reply {
  if (self.terminating || !self.bootstrapToken.length) {
    if (reply) reply(nil);
    return;
  }
  if (self.bearerAccessToken.length && self.bearerExpires.timeIntervalSinceNow > 0) {
    if (reply) reply(self.bearerAccessToken);
    return;
  }
  if (self.tokenWaiters) {
    if (reply) [self.tokenWaiters addObject:reply];
    return;
  }
  NSString *credential = self.attachedToExistingServer ? attachTicket(self.bootstrapToken) : self.bootstrapToken;
  if (!self.serverPort || !credential.length) {
    if (reply) reply(nil);
    return;
  }
  self.tokenWaiters = [NSMutableArray array];
  if (reply) [self.tokenWaiters addObject:reply];
  if (!self.localSession) {
    NSURLSessionConfiguration *options = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    options.HTTPShouldSetCookies = NO;
    options.HTTPCookieStorage = nil;
    options.URLCredentialStorage = nil;
    options.URLCache = nil;
    options.connectionProxyDictionary = @{};
    self.localSession = [NSURLSession sessionWithConfiguration:options delegate:self
                                                delegateQueue:NSOperationQueue.mainQueue];
  }
  NSURL *tokenUrl = [NSURL URLWithString:
      [NSString stringWithFormat:@"http://127.0.0.1:%u/oauth/token", self.serverPort]];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:tokenUrl];
  req.HTTPMethod = @"POST";
  [req setValue:@"application/x-www-form-urlencoded" forHTTPHeaderField:@"Content-Type"];
  NSString *body = [NSString stringWithFormat:
      @"grant_type=urn%%3Aietf%%3Aparams%%3Aoauth%%3Agrant-type%%3Atoken-exchange"
       "&subject_token=%@"
       "&subject_token_type=urn%%3At3%%3Aparams%%3Aoauth%%3Atoken-type%%3Aenvironment-bootstrap"
       "&requested_token_type=urn%%3Aietf%%3Aparams%%3Aoauth%%3Atoken-type%%3Aaccess_token"
       "&client_label=Desktop"
       "&client_device_type=desktop",
      credential];
  req.HTTPBody = [body dataUsingEncoding:NSUTF8StringEncoding];
  req.timeoutInterval = 60.0;
  [[self.localSession dataTaskWithRequest:req
      completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        id payload = !error && [(NSHTTPURLResponse *)response statusCode] == 200 && data.length
            ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
        NSDictionary *session = [payload isKindOfClass:NSDictionary.class] ? payload : nil;
        NSString *token = session[@"access_token"];
        NSNumber *lifetime = session[@"expires_in"];
        self.bearerAccessToken = [token isKindOfClass:NSString.class] && token.length ? token : nil;
        self.bearerExpires = [NSDate dateWithTimeIntervalSinceNow:
            [lifetime isKindOfClass:NSNumber.class] ? MAX(0, lifetime.doubleValue - 5) : 0];
        NSArray *waiting = self.tokenWaiters;
        self.tokenWaiters = nil;
        for (void (^callback)(NSString *) in waiting) callback(self.bearerAccessToken);
      }] resume];
}

- (NSString *)buildDesktopBridgeUserScript {
  NSString *localeId = [[NSLocale currentLocale] localeIdentifier] ?: @"en_US";
  localeId = [localeId stringByReplacingOccurrencesOfString:@"_" withString:@"-"];

  NSString *httpBase = [NSString stringWithFormat:@"http://127.0.0.1:%u", self.serverPort];
  NSString *wsBase = [NSString stringWithFormat:@"ws://127.0.0.1:%u", self.serverPort];

  return [NSString stringWithFormat:
    @"window.__SCRIPTC_PLATFORM__ = 'macOS native';\n"
    @"  window.__T3_NATIVE_HOST__ = true;\n"
    @"(function(){\n"
    @"  var reqSeq = 1;\n"
    @"  var pending = new Map();\n"
    @"  var stateListeners = new Set();\n"
    @"  var pointerListeners = new Set();\n"
    @"  var openLinkListeners = new Set();\n"
    @"  var findResultListeners = new Set();\n"
    @"  var voiceListeners = new Set();\n"
    @"  var recordingInputListeners = new Set();\n"
    @"  var fullscreenListeners = new Set();\n"
    @"  var menuActionListeners = new Set();\n"
    @"  var webLinkListeners = new Set();\n"
    @"  var portForwardsListeners = new Set();\n"
    @"  var isWindowFullscreen = false;\n"
    @"  var tabStates = new Map();\n"
    @"  var noopUnsub = function(){ return function(){}; };\n"
    @"  var bootstrapList = [%@];\n"
    @"  function invokeNative(op, payload) {\n"
    @"    return new Promise(function(resolve){\n"
    @"      var id = reqSeq++;\n"
    @"      pending.set(id, resolve);\n"
    @"      try {\n"
    @"        window.webkit.messageHandlers.scriptc.postMessage(JSON.stringify({ id: id, op: op, payload: payload }));\n"
    @"      } catch (e) {\n"
    @"        pending.delete(id);\n"
    @"        resolve({ ok: false, error: String(e) });\n"
    @"      }\n"
    @"    });\n"
    @"  }\n"
    @"  window.__scriptcNativeReply = function(msg){\n"
    @"    if (!msg) return;\n"
    @"    var r = pending.get(msg.id);\n"
    @"    if (r) { pending.delete(msg.id); r(msg); }\n"
    @"  };\n"
    @"  function defaultTabState(tabId){\n"
    @"    var cur = tabStates.get(tabId);\n"
    @"    if (cur) return cur;\n"
    @"    cur = {\n"
    @"      tabId: tabId, webContentsId: 1,\n"
    @"      navStatus: { kind: 'Idle' },\n"
    @"      canGoBack: false, canGoForward: false,\n"
    @"      zoomFactor: 1, pictureInPicture: false,\n"
    @"      colorScheme: 'system', audioMuted: false, audible: false,\n"
    @"      controller: 'human', capturing: false, viewerSize: null,\n"
    @"      updatedAt: new Date().toISOString()\n"
    @"    };\n"
    @"    tabStates.set(tabId, cur);\n"
    @"    return cur;\n"
    @"  }\n"
    @"  function emitTabState(tabId, next){\n"
    @"    tabStates.set(tabId, next);\n"
    @"    stateListeners.forEach(function(fn){ try { fn(tabId, next); } catch(e){} });\n"
    @"  }\n"
    @"  window.__scriptcNativeEvent = function(evt){\n"
    @"    if (!evt) return;\n"
    @"    if (evt.type === 'app:openUrl' && evt.data && evt.data.url) {\n"
    @"      webLinkListeners.forEach(function(fn){ try { fn(String(evt.data.url)); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'menu:action' && evt.data && evt.data.action) {\n"
    @"      menuActionListeners.forEach(function(fn){ try { fn(String(evt.data.action)); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'window:fullscreen' && evt.data) {\n"
    @"      isWindowFullscreen = Boolean(evt.data.fullscreen);\n"
    @"      fullscreenListeners.forEach(function(fn){ try { fn(isWindowFullscreen); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'preview:pointer' && evt.data) {\n"
    @"      pointerListeners.forEach(function(fn){ try { fn(evt.data); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'preview:openLink' && evt.data) {\n"
    @"      openLinkListeners.forEach(function(fn){ try { fn(evt.data); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'preview:findResult' && evt.data) {\n"
    @"      findResultListeners.forEach(function(fn){ try { fn(evt.data); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'preview:voice' && evt.data) {\n"
    @"      voiceListeners.forEach(function(fn){ try { fn(evt.data.tabId, evt.data.event); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type === 'preview:recordingInput' && evt.data) {\n"
    @"      recordingInputListeners.forEach(function(fn){ try { fn(evt.data); } catch(e){} });\n"
    @"      return;\n"
    @"    }\n"
    @"    if (evt.type !== 'webview:state' || !evt.data) return;\n"
    @"    var d = evt.data;\n"
    @"    var tabId = String(d.id || 'default');\n"
    @"    var prev = defaultTabState(tabId);\n"
    @"    var url = String(d.url || '');\n"
    @"    var title = String(d.title || url || 'Browser');\n"
    @"    var navStatus;\n"
    @"    if (d.error) {\n"
    @"      navStatus = { kind: 'LoadFailed', url: url || 'about:blank', title: title, code: Number(d.code || -1), description: String(d.error) };\n"
    @"    } else if (!url || url === 'about:blank') {\n"
    @"      navStatus = { kind: 'Idle' };\n"
    @"    } else if (d.loading) {\n"
    @"      navStatus = { kind: 'Loading', url: url, title: title };\n"
    @"    } else {\n"
    @"      navStatus = { kind: 'Success', url: url, title: title };\n"
    @"    }\n"
    @"    var next = Object.assign({}, prev, {\n"
    @"      navStatus: navStatus,\n"
    @"      canGoBack: Boolean(d.canGoBack),\n"
    @"      canGoForward: Boolean(d.canGoForward),\n"
    @"      updatedAt: new Date().toISOString()\n"
    @"    });\n"
    @"    if (d.favicon && d.favicon.dataUrl) next.favicon = d.favicon;\n"
    @"    emitTabState(tabId, next);\n"
    @"  };\n"
    @"  window.__t3NativeSyncPreviewRect = function(tabId, rect, initialUrl){\n"
    @"    var payload = { id: tabId, rect: rect };\n"
    @"    if (initialUrl && initialUrl !== 'about:blank') payload.url = initialUrl;\n"
    @"    return invokeNative('webview.open', JSON.stringify(payload));\n"
    @"  };\n"
    @"  window.__t3NativeEvalPreview = async function(tabId, script){\n"
    @"    var r = await invokeNative('webview.eval', JSON.stringify({ id: tabId, script: String(script || '') }));\n"
    @"    if (!r || !r.ok) throw new Error((r && r.error) || 'eval failed');\n"
    @"    return r.result || '';\n"
    @"  };\n"
    @"  function base64ToUint8Array(b64){\n"
    @"    var bin = atob(b64 || '');\n"
    @"    var out = new Uint8Array(bin.length);\n"
    @"    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);\n"
    @"    return out;\n"
    @"  }\n"
    @"  function uint8ArrayToBase64(bytes){\n"
    @"    var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);\n"
    @"    var chunks = [];\n"
    @"    for (var i = 0; i < arr.length; i += 8192) {\n"
    @"      chunks.push(String.fromCharCode.apply(null, Array.prototype.slice.call(arr, i, i + 8192)));\n"
    @"    }\n"
    @"    return btoa(chunks.join(''));\n"
    @"  }\n"
    @"  var preview = {\n"
    @"    setForwardedShortcuts: async function(){},\n"
    @"    createTab: async function(tabId){ emitTabState(tabId, defaultTabState(tabId)); },\n"
    @"    closeTab: async function(tabId){ tabStates.delete(tabId); await invokeNative('webview.close', String(tabId)); },\n"
    @"    registerWebview: async function(){},\n"
    @"    navigate: async function(tabId, url){\n"
    @"      var norm = await invokeNative('core.normalizeUrl', String(url || ''));\n"
    @"      var target = (norm && norm.ok && norm.result) ? String(norm.result) : String(url || 'about:blank');\n"
    @"      var prev = defaultTabState(tabId);\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { navStatus: target === 'about:blank' ? { kind: 'Idle' } : { kind: 'Loading', url: target, title: target }, updatedAt: new Date().toISOString() }));\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'navigate', url: target }));\n"
    @"    },\n"
    @"    goBack: async function(tabId){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'back' })); },\n"
    @"    goForward: async function(tabId){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'forward' })); },\n"
    @"    refresh: async function(tabId){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'reload' })); },\n"
    @"    hardReload: async function(tabId){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'hardReload' })); },\n"
    @"    stopLoading: async function(tabId){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'stop' })); },\n"
    @"    zoomIn: async function(tabId){\n"
    @"      var prev = defaultTabState(tabId); var z = Math.min(3, Math.round((prev.zoomFactor + 0.1) * 100) / 100);\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'zoom', zoomFactor: z }));\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { zoomFactor: z, updatedAt: new Date().toISOString() }));\n"
    @"    },\n"
    @"    zoomOut: async function(tabId){\n"
    @"      var prev = defaultTabState(tabId); var z = Math.max(0.25, Math.round((prev.zoomFactor - 0.1) * 100) / 100);\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'zoom', zoomFactor: z }));\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { zoomFactor: z, updatedAt: new Date().toISOString() }));\n"
    @"    },\n"
    @"    resetZoom: async function(tabId){\n"
    @"      var prev = defaultTabState(tabId);\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'zoom', zoomFactor: 1 }));\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { zoomFactor: 1, updatedAt: new Date().toISOString() }));\n"
    @"    },\n"
    @"    setZoomFactor: async function(tabId, z){\n"
    @"      var prev = defaultTabState(tabId); var n = Number(z || 1);\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'zoom', zoomFactor: n }));\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { zoomFactor: n, updatedAt: new Date().toISOString() }));\n"
    @"    },\n"
    @"    setColorScheme: async function(tabId, cs){\n"
    @"      var prev = defaultTabState(tabId);\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'colorScheme', colorScheme: cs }));\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { colorScheme: cs, updatedAt: new Date().toISOString() }));\n"
    @"    },\n"
    @"    setAudioMuted: async function(tabId, muted){\n"
    @"      var prev = defaultTabState(tabId);\n"
    @"      await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'audioMuted', muted: Boolean(muted) }));\n"
    @"      emitTabState(tabId, Object.assign({}, prev, { audioMuted: Boolean(muted), updatedAt: new Date().toISOString() }));\n"
    @"    },\n"
    @"    findInPage: async function(tabId, text, options){\n"
    @"      await invokeNative('preview.findInPage', JSON.stringify({ tabId: tabId, text: String(text || ''), options: options || { forward: true, newSession: true } }));\n"
    @"    },\n"
    @"    stopFindInPage: async function(tabId){\n"
    @"      await invokeNative('preview.stopFindInPage', String(tabId || ''));\n"
    @"    },\n"
    @"    setShown: async function(tabId, shown){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'shown', visible: Boolean(shown) })); },\n"
    @"    setCaptureDrawn: async function(){},\n"
    @"    openDevTools: async function(tabId){ await invokeNative('webview.control', JSON.stringify({ id: tabId, action: 'devtools' })); },\n"
    @"    clearCookies: async function(){ await invokeNative('preview.clearCookies', ''); },\n"
    @"    clearCache: async function(){ await invokeNative('preview.clearCache', ''); },\n"
    @"    wipeAllPreviewSessions: async function(){\n"
    @"      tabStates.clear();\n"
    @"      var r = await invokeNative('preview.wipeAllPreviewSessions', '');\n"
    @"      if (!r || !r.ok) throw new Error((r && r.error) || 'Failed to wipe preview sessions');\n"
    @"    },\n"
    @"    getPreviewConfig: async function(){ return { partition: 'persist:n8gnull-preview-user', webPreferences: '', preloadUrl: 'wkwebview://n8gnull-preview-guest' }; },\n"
    @"    onTunnelAccessRequest: noopUnsub,\n"
    @"    resolveTunnelAccess: async function(){},\n"
    @"    forwardPort: async function(envId, port){\n"
    @"      var fwd = await callLocalDesktopApi('/api/desktop/port-forwards/start', 'POST', { environmentId: envId, remotePort: port });\n"
    @"      void emitPortForwardsUpdate();\n"
    @"      return fwd;\n"
    @"    },\n"
    @"    stopPortForward: async function(envId, port){\n"
    @"      await callLocalDesktopApi('/api/desktop/port-forwards/stop', 'POST', { environmentId: envId, remotePort: port });\n"
    @"      void emitPortForwardsUpdate();\n"
    @"    },\n"
    @"    listPortForwards: async function(){\n"
    @"      return await callLocalDesktopApi('/api/desktop/port-forwards', 'GET');\n"
    @"    },\n"
    @"    sharesLoopback: async function(envId){\n"
    @"      var r = await callLocalDesktopApi('/api/desktop/port-forwards/shares-loopback', 'POST', { environmentId: envId });\n"
    @"      return Boolean(r && r.sharesLoopback);\n"
    @"    },\n"
    @"    onPortForwards: function(fn){\n"
    @"      portForwardsListeners.add(fn);\n"
    @"      return function(){ portForwardsListeners.delete(fn); };\n"
    @"    },\n"
    @"    listBrowserImportSources: async function(){ return []; },\n"
    @"    importBrowserCookies: async function(){ return { importedCount: 0, skippedCount: 0 }; },\n"
    @"    setAnnotationTheme: async function(theme){ await invokeNative('preview.setAnnotationTheme', JSON.stringify(theme || null)); },\n"
    @"    setAnnotationSendEnabled: async function(tabId, enabled){ await invokeNative('preview.setAnnotationSendEnabled', JSON.stringify({ tabId: tabId, enabled: Boolean(enabled) })); },\n"
    @"    annotationVoice: {\n"
    @"      onEvent: function(fn){ voiceListeners.add(fn); return function(){ voiceListeners.delete(fn); }; },\n"
    @"      update: async function(state){ await invokeNative('preview.updateAnnotationVoice', JSON.stringify(state || null)); }\n"
    @"    },\n"
    @"    pickElement: async function(tabId, voice){\n"
    @"      var r = await invokeNative('preview.pickElement', JSON.stringify({ tabId: tabId, voice: voice || null }));\n"
    @"      if (!r || !r.ok) throw new Error((r && r.error) || 'Element picker unavailable');\n"
    @"      return r.result || null;\n"
    @"    },\n"
    @"    cancelPickElement: async function(tabId){ await invokeNative('preview.cancelPickElement', String(tabId || '')); },\n"
    @"    captureScreenshot: async function(tabId){\n"
    @"      var r = await invokeNative('preview.captureScreenshot', String(tabId || ''));\n"
    @"      if (r && r.ok && r.result) return r.result;\n"
    @"      return { _tag: 'PreviewCaptureFailure', reason: 'capture-failed', message: (r && r.error) || 'Capture failed' };\n"
    @"    },\n"
    @"    revealArtifact: async function(path){ await invokeNative('preview.revealArtifact', String(path || '')); },\n"
    @"    copyArtifactToClipboard: async function(path){ await invokeNative('preview.copyArtifactToClipboard', String(path || '')); },\n"
    @"    readArtifact: async function(artifactId, maxBytes){\n"
    @"      var r = await invokeNative('preview.readArtifact', JSON.stringify({ artifactId: artifactId, maxBytes: Number(maxBytes || 26214400) }));\n"
    @"      if (!r || !r.ok) throw new Error((r && r.error) || 'Failed to read artifact');\n"
    @"      return base64ToUint8Array(r.result || '');\n"
    @"    },\n"
    @"    pictureInPicture: { open: async function(){}, close: async function(){} },\n"
    @"    recording: {\n"
    @"      onInput: function(fn){ recordingInputListeners.add(fn); return function(){ recordingInputListeners.delete(fn); }; },\n"
    @"      startScreencast: async function(){},\n"
    @"      stopScreencast: async function(){},\n"
    @"      save: async function(){ return { id: '', path: '', mimeType: 'video/webm', sizeBytes: 0 }; }\n"
    @"    },\n"
    @"    onStateChange: function(fn){\n"
    @"      stateListeners.add(fn);\n"
    @"      tabStates.forEach(function(st, tid){ try { fn(tid, st); } catch(e){} });\n"
    @"      return function(){ stateListeners.delete(fn); };\n"
    @"    },\n"
    @"    onPointerEvent: function(fn){ pointerListeners.add(fn); return function(){ pointerListeners.delete(fn); }; },\n"
    @"    onOpenLink: function(fn){ openLinkListeners.add(fn); return function(){ openLinkListeners.delete(fn); }; },\n"
    @"    onFindResult: function(fn){ findResultListeners.add(fn); return function(){ findResultListeners.delete(fn); }; }\n"
    @"  };\n"
    @"  var httpBaseUrl = %@;\n"
    @"  async function callLocalDesktopApi(path, method, payload){\n"
    @"    var tokRes = await invokeNative('auth.getBearerToken', '');\n"
    @"    if (!tokRes || !tokRes.ok || !tokRes.result) {\n"
    @"      throw new Error((tokRes && tokRes.error) || 'Failed to obtain local bearer token');\n"
    @"    }\n"
    @"    var init = {\n"
    @"      method: method || 'POST',\n"
    @"      headers: { 'Authorization': 'Bearer ' + String(tokRes.result) }\n"
    @"    };\n"
    @"    if (payload !== undefined) {\n"
    @"      init.headers['Content-Type'] = 'application/json';\n"
    @"      init.body = JSON.stringify(payload);\n"
    @"    }\n"
    @"    var res = await fetch(httpBaseUrl + path, init);\n"
    @"    var raw = await res.text();\n"
    @"    var parsed = null;\n"
    @"    if (raw) { try { parsed = JSON.parse(raw); } catch(_) {} }\n"
    @"    if (!res.ok) {\n"
    @"      var msg = (parsed && typeof parsed.message === 'string' && parsed.message) ? parsed.message : (raw || ('HTTP ' + res.status));\n"
    @"      throw new Error(msg);\n"
    @"    }\n"
    @"    return parsed;\n"
    @"  }\n"
    @"  async function emitPortForwardsUpdate(){\n"
    @"    try {\n"
    @"      var list = await callLocalDesktopApi('/api/desktop/port-forwards', 'GET');\n"
    @"      if (Array.isArray(list)) {\n"
    @"        portForwardsListeners.forEach(function(fn){ try { fn(list); } catch(_){} });\n"
    @"      }\n"
    @"    } catch(_) {}\n"
    @"  }\n"
    @"  var defaultUpdateState = {\n"
    @"    enabled: false,\n"
    @"    status: 'disabled',\n"
    @"    channel: 'latest',\n"
    @"    currentVersion: '0.1.15',\n"
    @"    hostArch: 'arm64',\n"
    @"    appArch: 'arm64',\n"
    @"    runningUnderArm64Translation: false,\n"
    @"    availableVersion: null,\n"
    @"    downloadedVersion: null,\n"
    @"    releaseNotes: [],\n"
    @"    omittedReleaseCount: 0,\n"
    @"    downloadPercent: null,\n"
    @"    checkedAt: null,\n"
    @"    message: null,\n"
    @"    errorContext: null,\n"
    @"    canRetry: false\n"
    @"  };\n"
    @"  var defaultCliState = { supported: false, installedPath: null, onPath: false, launcherPath: null };\n"
    @"  var defaultExposureState = {\n"
    @"    mode: 'local-only',\n"
    @"    endpointUrl: httpBaseUrl,\n"
    @"    advertisedHost: '127.0.0.1',\n"
    @"    tailscaleServeEnabled: false,\n"
    @"    tailscaleServePort: 443\n"
    @"  };\n"
    @"  var defaultWslState = {\n"
    @"    enabled: false,\n"
    @"    distro: null,\n"
    @"    available: false,\n"
    @"    wslOnly: false,\n"
    @"    distros: [],\n"
    @"    preflightError: null\n"
    @"  };\n"
    @"  var defaultSnapShotState = {\n"
    @"    mode: 'unavailable',\n"
    @"    shortcut: 'CommandOrControl+Shift+2',\n"
    @"    shortcutRegistered: false,\n"
    @"    shortcutMessage: null,\n"
    @"    message: null\n"
    @"  };\n"
    @"  window.desktopBridge = {\n"
    @"    connectConfig: null,\n"
    @"    getAppBranding: function(){ return { baseName: 'n8gnull', stageLabel: null, displayName: 'n8gnull' }; },\n"
    @"    getRelayTelemetryEnabled: function(){ return false; },\n"
    @"    getPathForFile: function(f){ return (f && f.path) ? String(f.path) : ''; },\n"
    @"    getClientPlatform: function(){ return 'darwin'; },\n"
    @"    setNotificationBadge: async function(arg){ await invokeNative('notification.setBadge', JSON.stringify(arg || {})); },\n"
    @"    onNotificationBadgeClear: noopUnsub,\n"
    @"    onTrackpadScrollBegin: noopUnsub,\n"
    @"    onTrackpadScrollEnd: noopUnsub,\n"
    @"    revealWindow: async function(){ await invokeNative('window.reveal', ''); },\n"
    @"    allowThreadPopout: async function(name){ var r = await invokeNative('window.allowPopout', String(name)); if (!r.ok) throw new Error('Cannot open this window'); },\n"
    @"    revealThreadPopout: async function(name){ await invokeNative('window.revealPopout', String(name)); },\n"
    @"    getSystemLocale: function(){ return '%@'; },\n"
    @"    getPreferredSystemLanguages: function(){ return ['%@']; },\n"
    @"    getLocalEnvironmentBootstraps: function(){ return bootstrapList; },\n"
    @"    getLocalEnvironmentEnabled: function(){ return true; },\n"
    @"    setLocalEnvironmentEnabled: async function(){},\n"
    @"    getLocalEnvironmentBearerToken: async function(){\n"
    @"      var r = await invokeNative('auth.getBearerToken', '');\n"
    @"      if (r && r.ok && r.result) return String(r.result);\n"
    @"      throw new Error((r && r.error) || 'Failed to obtain local bearer token');\n"
    @"    },\n"
    @"    getClientSettings: async function(){\n"
    @"      var r = await invokeNative('storage.read', 'client-settings.json');\n"
    @"      if (r && r.ok && r.result) { try { return JSON.parse(r.result); } catch(e){} }\n"
    @"      return null;\n"
    @"    },\n"
    @"    setClientSettings: async function(s){ await invokeNative('storage.write', JSON.stringify({ file: 'client-settings.json', content: JSON.stringify(s) })); },\n"
    @"    getConnectionCatalog: async function(){\n"
    @"      var r = await invokeNative('storage.read', 'connection-catalog.json');\n"
    @"      return (r && r.ok && r.result) ? String(r.result) : null;\n"
    @"    },\n"
    @"    setConnectionCatalog: async function(c, sshTunnelClaim){\n"
    @"      var r = await invokeNative('storage.write', JSON.stringify({ file: 'connection-catalog.json', content: String(c) }));\n"
    @"      var ok = Boolean(r && r.ok);\n"
    @"      if (ok && sshTunnelClaim) {\n"
    @"        try { await callLocalDesktopApi('/api/desktop/ssh/release-claim', 'POST', { claim: String(sshTunnelClaim), retain: true }); } catch(_) {}\n"
    @"      }\n"
    @"      return ok;\n"
    @"    },\n"
    @"    discoverSshHosts: async function(){\n"
    @"      var hosts = await callLocalDesktopApi('/api/desktop/ssh/discover', 'POST', {});\n"
    @"      return Array.isArray(hosts) ? hosts : [];\n"
    @"    },\n"
    @"    resolveSshHost: async function(a){\n"
    @"      return await callLocalDesktopApi('/api/desktop/ssh/resolve', 'POST', { alias: String(a || '') });\n"
    @"    },\n"
    @"    requestSnapShotPermissions: async function(){},\n"
    @"    getSnapShotState: async function(){ return defaultSnapShotState; },\n"
    @"    setupSnapShot: async function(){},\n"
    @"    previewSnapShotConfig: async function(){ return null; },\n"
    @"    applySnapShotConfig: async function(){ return { backupPath: null, warning: null }; },\n"
    @"    checkSnapShotShortcut: async function(){ return { available: true, message: null }; },\n"
    @"    setSnapShotShortcutSuppressed: async function(){},\n"
    @"    listPendingSnapShots: async function(){ return []; },\n"
    @"    readSnapShot: async function(){ return null; },\n"
    @"    setSnapShotAnimationDestination: async function(){},\n"
    @"    dismissSnapShotAnimation: async function(){},\n"
    @"    acknowledgeSnapShot: async function(){},\n"
    @"    ensureSshEnvironment: async function(target, options){\n"
    @"      return await callLocalDesktopApi('/api/desktop/ssh/ensure', 'POST', { target: target, options: options || undefined });\n"
    @"    },\n"
    @"    releaseSshTunnelClaim: async function(claim){\n"
    @"      if (!claim) return;\n"
    @"      await callLocalDesktopApi('/api/desktop/ssh/release-claim', 'POST', { claim: String(claim), retain: false });\n"
    @"    },\n"
    @"    disconnectSshEnvironment: async function(target){\n"
    @"      await callLocalDesktopApi('/api/desktop/ssh/disconnect', 'POST', { target: target });\n"
    @"      void emitPortForwardsUpdate();\n"
    @"    },\n"
    @"    fetchSshEnvironmentDescriptor: async function(url){\n"
    @"      return await callLocalDesktopApi('/api/desktop/ssh/fetch-descriptor', 'POST', { httpBaseUrl: String(url || '') });\n"
    @"    },\n"
    @"    bootstrapSshBearerSession: async function(url, credential){\n"
    @"      return await callLocalDesktopApi('/api/desktop/ssh/bootstrap-bearer', 'POST', { httpBaseUrl: String(url || ''), credential: String(credential || '') });\n"
    @"    },\n"
    @"    fetchSshSessionState: async function(url, bearerToken){\n"
    @"      return await callLocalDesktopApi('/api/desktop/ssh/fetch-session', 'POST', { httpBaseUrl: String(url || ''), bearerToken: String(bearerToken || '') });\n"
    @"    },\n"
    @"    onSshPasswordPrompt: noopUnsub,\n"
    @"    onSshPasswordPromptSettled: noopUnsub,\n"
    @"    resolveSshPasswordPrompt: async function(){},\n"
    @"    getServerExposureState: async function(){ return defaultExposureState; },\n"
    @"    setServerExposureMode: async function(m){ return Object.assign({}, defaultExposureState, { mode: m }); },\n"
    @"    setTailscaleServeEnabled: async function(inp){ return Object.assign({}, defaultExposureState, { tailscaleServeEnabled: Boolean(inp && inp.enabled) }); },\n"
    @"    getAdvertisedEndpoints: async function(){ return []; },\n"
    @"    getWslState: async function(){ return defaultWslState; },\n"
    @"    setWslBackendEnabled: async function(){ return defaultWslState; },\n"
    @"    setWslDistro: async function(){ return defaultWslState; },\n"
    @"    setWslOnly: async function(){ return defaultWslState; },\n"
    @"    pickFolder: async function(opts){\n"
    @"      var r = await invokeNative('dialog.pickFolder', JSON.stringify(opts || {}));\n"
    @"      return (r && r.ok && r.result) ? String(r.result) : null;\n"
    @"    },\n"
    @"    toLocalBackendPath: async function(_b, p){ return p; },\n"
    @"    pickProjectFavicon: async function(){ return null; },\n"
    @"    pickThemeFiles: async function(){ return null; },\n"
    @"    setTheme: async function(theme){ var tid = (typeof document !== 'undefined' && document.documentElement) ? document.documentElement.getAttribute('data-theme-id') : null; var mono = !tid || tid === 'n8gnull'; await invokeNative('window.setTheme', JSON.stringify({ theme: String(theme || 'system'), monochrome: mono })); },\n"
    @"    showContextMenu: async function(){ return null; },\n"
    @"    receiveProviderAuthCallback: async function(){ throw new Error('OAuth callback unavailable'); },\n"
    @"    cancelProviderAuthCallback: async function(){},\n"
    @"    startFileDrag: async function(){ return false; },\n"
    @"    openExternal: async function(url){ var r = await invokeNative('shell.openExternal', String(url || '')); return Boolean(r && r.ok); },\n"
    @"    readMedia: async function(){ return null; },\n"
    @"    writeClipboardPng: async function(png){ await invokeNative('clipboard.writePng', uint8ArrayToBase64(png)); },\n"
    @"    openSystemSettings: async function(){ return false; },\n"
    @"    checkSystemPermission: async function(){ return true; },\n"
    @"    probeRemoteEditors: async function(){ return ['vscode', 'cursor', 'zed']; },\n"
    @"    pasteAsText: async function(){},\n"
    @"    onMenuAction: function(fn){ menuActionListeners.add(fn); return function(){ menuActionListeners.delete(fn); }; },\n"
    @"    onSnapShotEvent: noopUnsub,\n"
    @"    onQuitShortcut: noopUnsub,\n"
    @"    getWindowFullscreenState: function(){ return isWindowFullscreen; },\n"
    @"    onWindowFullscreenStateChange: function(fn){ fullscreenListeners.add(fn); return function(){ fullscreenListeners.delete(fn); }; },\n"
    @"    getWindowZoomFactor: function(){ return 1; },\n"
    @"    getUpdateState: async function(){ return defaultUpdateState; },\n"
    @"    setUpdateChannel: async function(c){ return Object.assign({}, defaultUpdateState, { channel: c || 'latest' }); },\n"
    @"    checkForUpdate: async function(){ return { checked: false, state: defaultUpdateState }; },\n"
    @"    downloadUpdate: async function(){ return { accepted: false, completed: false, state: defaultUpdateState }; },\n"
    @"    installUpdate: async function(){ return { accepted: false, completed: false, state: defaultUpdateState }; },\n"
    @"    onUpdateState: noopUnsub,\n"
    @"    cliCommand: { getState: async function(){ return defaultCliState; }, install: async function(){ return defaultCliState; }, uninstall: async function(){ return defaultCliState; }, addToPath: async function(){ return defaultCliState; } },\n"
    @"    webLinks: { setReady: async function(){ await invokeNative('webLinks.setReady', ''); }, onOpen: function(fn){ webLinkListeners.add(fn); return function(){ webLinkListeners.delete(fn); }; } },\n"
    @"    appActivation: { setReady: async function(){}, complete: async function(){}, onRequest: noopUnsub },\n"
    @"    preview: preview\n"
    @"  };\n"
    @"  if (typeof window.Notification === 'undefined') {\n"
    @"    var _notifPermission = 'default';\n"
    @"    var _notifListeners = new Map();\n"
    @"    var _notifSeq = 0;\n"
    @"    window.__n8gnullNotificationClicked = function(tag) {\n"
    @"      var entry = _notifListeners.get(String(tag || ''));\n"
    @"      if (!entry) return;\n"
    @"      _notifListeners.delete(String(tag || ''));\n"
    @"      try { if (typeof entry.onclick === 'function') entry.onclick(); } catch(_) {}\n"
    @"      for (var i = 0; i < entry.listeners.length; i++) {\n"
    @"        try { entry.listeners[i](); } catch(_) {}\n"
    @"      }\n"
    @"    };\n"
    @"    function NativeNotification(title, options) {\n"
    @"      var opts = options || {};\n"
    @"      this.title = String(title || '');\n"
    @"      this.body = opts.body ? String(opts.body) : '';\n"
    @"      this.tag = opts.tag ? String(opts.tag) : ('n8gnull-' + (++_notifSeq));\n"
    @"      this.onclick = null;\n"
    @"      var entry = { listeners: [], get onclick() { return selfRef.onclick; } };\n"
    @"      var selfRef = this;\n"
    @"      this._entry = entry;\n"
    @"      _notifListeners.set(this.tag, entry);\n"
    @"      void invokeNative('notification.show', JSON.stringify({ title: this.title, body: this.body, tag: this.tag, silent: Boolean(opts.silent) }));\n"
    @"    }\n"
    @"    NativeNotification.prototype.addEventListener = function(type, fn) {\n"
    @"      if (type === 'click' && typeof fn === 'function') this._entry.listeners.push(fn);\n"
    @"    };\n"
    @"    NativeNotification.prototype.removeEventListener = function(type, fn) {\n"
    @"      if (type === 'click') this._entry.listeners = this._entry.listeners.filter(function(f){ return f !== fn; });\n"
    @"    };\n"
    @"    NativeNotification.prototype.close = function() {\n"
    @"      _notifListeners.delete(this.tag);\n"
    @"      void invokeNative('notification.close', this.tag);\n"
    @"    };\n"
    @"    Object.defineProperty(NativeNotification, 'permission', {\n"
    @"      get: function() { return _notifPermission; },\n"
    @"      enumerable: true\n"
    @"    });\n"
    @"    NativeNotification.requestPermission = async function(cb) {\n"
    @"      try {\n"
    @"        var r = await invokeNative('notification.requestPermission', '');\n"
    @"        _notifPermission = (r && r.ok && r.result === 'granted') ? 'granted' : 'denied';\n"
    @"      } catch(_) {\n"
    @"        _notifPermission = 'denied';\n"
    @"      }\n"
    @"      if (typeof cb === 'function') { try { cb(_notifPermission); } catch(_) {} }\n"
    @"      return _notifPermission;\n"
    @"    };\n"
    @"    window.Notification = NativeNotification;\n"
    @"    void invokeNative('notification.getPermission', '').then(function(r) {\n"
    @"      if (r && r.ok && (r.result === 'granted' || r.result === 'denied' || r.result === 'default')) {\n"
    @"        _notifPermission = r.result;\n"
    @"      }\n"
    @"    }).catch(function(){});\n"
    @"  }\n"
    @"  function isInDragRegion(target) {\n"
    @"    if (!target || target.nodeType !== 1) return false;\n"
    @"    if (target.closest('button, a, input, textarea, select, [role=\"button\"], [role=\"menuitem\"], [role=\"tab\"], [contenteditable], [data-drag-region-clipped-no-drag]')) return false;\n"
    @"    var el = target;\n"
    @"    while (el && el !== document.documentElement) {\n"
    @"      var ar = getComputedStyle(el).getPropertyValue('-webkit-app-region').trim();\n"
    @"      if (ar === 'no-drag') return false;\n"
    @"      if (ar === 'drag' || (el.classList && el.classList.contains('drag-region'))) return true;\n"
    @"      el = el.parentElement;\n"
    @"    }\n"
    @"    return false;\n"
    @"  }\n"
    @"  document.addEventListener('mousedown', function(e) {\n"
    @"    if (e.button !== 0 || e.detail > 1) return;\n"
    @"    if (isInDragRegion(e.target)) {\n"
    @"      invokeNative('window.startDrag', '');\n"
    @"    }\n"
    @"  }, true);\n"
    @"  document.addEventListener('dblclick', function(e) {\n"
    @"    if (e.button !== 0) return;\n"
    @"    if (isInDragRegion(e.target)) {\n"
    @"      invokeNative('window.doubleClickTitlebar', '');\n"
    @"    }\n"
    @"  }, true);\n"
    @"})();\n",
    self.serverPort > 0
      ? [NSString stringWithFormat:@"{ id: 'primary', label: 'Local', httpBaseUrl: '%@', wsBaseUrl: '%@' }", httpBase, wsBase]
      : @"",
    [NSString stringWithFormat:@"'%@'", httpBase],
    localeId,
    localeId];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  (void)notification;
  self.childWebViews = [NSMutableDictionary dictionary];
  self.pendingPickReqIds = [NSMutableDictionary dictionary];
  self.annotationSendEnabled = [NSMutableDictionary dictionary];
  self.artifactPaths = [NSMutableDictionary dictionary];
  self.findOrdinals = [NSMutableDictionary dictionary];
  if (!self.pendingDeepLinks) {
    self.pendingDeepLinks = [NSMutableArray array];
  }
  self.t3HomeDir = n8gnullResolveHomeDir();
  if ([[NSBundle mainBundle] bundleIdentifier].length > 0) {
    UNUserNotificationCenter.currentNotificationCenter.delegate = self;
  }
  [self setupMainMenu];

  NSRect frame = NSMakeRect(0, 0, 1380, 880);
  NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                            NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable |
                            NSWindowStyleMaskFullSizeContentView;
  self.window = [[NSWindow alloc] initWithContentRect:frame
                                            styleMask:style
                                              backing:NSBackingStoreBuffered
                                                defer:NO];
  self.window.releasedWhenClosed = NO;
  self.window.title = @"";
  self.window.titleVisibility = NSWindowTitleHidden;
  self.window.titlebarAppearsTransparent = YES;
  self.monochromeChrome = YES;
  self.window.movableByWindowBackground = NO;
  n8gnullApplyWindowThemeChrome(self.window, self.explicitTheme, self.monochromeChrome);
  [self.popouts applyTheme:self.explicitTheme monochrome:self.monochromeChrome];
  self.window.delegate = self;

  // Unified transparent toolbar expands the native titlebar container to 52pt so
  // inset traffic lights sit vertically centered inside --workspace-topbar-height without clipping.
  NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"N8GnullTitlebar"];
  self.window.toolbar = toolbar;
  if (@available(macOS 11.0, *)) {
    self.window.toolbarStyle = NSWindowToolbarStyleUnified;
  }

  [self.window center];
  self.window.contentView.wantsLayer = YES;

  self.window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
  [self.window makeKeyAndOrderFront:nil];
  [self syncMacosWindowButtons];
  [NSApp activateIgnoringOtherApps:YES];

  const char *devUrlEnv = getenv("N8GNULL_DEV_URL");
  NSString *devUrl = (devUrlEnv && devUrlEnv[0]) ? [NSString stringWithUTF8String:devUrlEnv] : nil;

  // Always start (or warm-attach) the real n8gnull server asynchronously unless N8GNULL_SKIP_SERVER=1
  const char *skipServer = getenv("N8GNULL_SKIP_SERVER");
  BOOL serverSkipped = (skipServer && strcmp(skipServer, "1") == 0);
  BOOL launchedOk = self.t3HomeDir.length > 0 && (!serverSkipped || devUrl.length > 0) &&
      (!devUrl || n8gnullIsAppOrigin([NSURL URLWithString:devUrl], [NSURL URLWithString:devUrl]));
  if (launchedOk && !serverSkipped) {
    launchedOk = [self launchServerAsync];
  } else {
    self.serverReady = launchedOk;
  }

  WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
  cfg.websiteDataStore = n8gnullMainShellDataStore();
  // Popouts are authorized by the bridge and restricted to a blank document.
  cfg.preferences.javaScriptCanOpenWindowsAutomatically = YES;
  WKUserContentController *ucc = cfg.userContentController;
  [ucc addScriptMessageHandler:self name:@"scriptc"];

  WKUserScript *bridgeScript = [[WKUserScript alloc]
        initWithSource:[self buildDesktopBridgeUserScript]
         injectionTime:WKUserScriptInjectionTimeAtDocumentStart
      forMainFrameOnly:YES];
  [ucc addUserScript:bridgeScript];

  self.webView = [[T3WebView alloc] initWithFrame:self.window.contentView.bounds configuration:cfg];
  [self.webView setValue:@NO forKey:@"drawsBackground"];
  const char *devToolsEnv = getenv("N8GNULL_DEVTOOLS");
  BOOL allowInspect = (devUrl != nil) || (devToolsEnv && strcmp(devToolsEnv, "1") == 0);
  if (@available(macOS 13.3, *)) {
    self.webView.inspectable = allowInspect;
  }
  self.webView.navigationDelegate = self;
  self.webView.UIDelegate = self;
  self.popouts = [[N3ThreadPopouts alloc] initWithOpener:self.webView];
  self.webView.wantsLayer = YES;
  self.webView.layer.zPosition = 0;
  self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  [self.window.contentView addSubview:self.webView];

  // Live system appearance sync (Dark <-> Light pure monochrome with zero stale ground).
  [[NSDistributedNotificationCenter defaultCenter]
      addObserver:self
         selector:@selector(onSystemAppearanceChanged:)
             name:@"AppleInterfaceThemeChangedNotification"
           object:nil];
  [NSApp addObserver:self
          forKeyPath:@"effectiveAppearance"
             options:NSKeyValueObservingOptionNew
             context:NULL];
  self.observingAppearance = YES;

  self.previewGuestScript = loadPreviewGuestScript(loadRuntimeHints());
  [self hostLog:[NSString stringWithFormat:@"preview-guest.js loaded (%lu bytes)",
                          (unsigned long)self.previewGuestScript.length]];

  if (!launchedOk) {
    [self showMainShellErrorTitle:@"Local server unavailable"
                             body:@"Check the local server and the selected data folder, then reopen the app."];
    return;
  }

  NSURL *targetUrl =
      devUrl != nil
          ? [NSURL URLWithString:devUrl]
          : [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%u/#/", self.serverPort]];
  self.pendingTargetUrl = targetUrl;
  [self.popouts setAppTargetUrl:targetUrl];
  [self hostLog:@"Loading local browsing rules."];
  // No network document loads until the content rules are installed.
  n8gnullInstallLoopbackContentRuleList(ucc, ^(BOOL installed) {
    [self hostLog:[NSString stringWithFormat:@"loopback WKContentRuleList installed=%d", installed ? 1 : 0]];
    if (!installed) {
      self.loopbackRuleListInstalled = NO;
      [self hostLog:@"FATAL: refusing to load main WKWebView without loopback WKContentRuleList"];
      [self showMainShellErrorTitle:@"Unable to open the workspace"
                               body:@"WebKit could not load the local browsing rules. Reopen the app to try again."];
      return;
    }
    self.loopbackRuleListInstalled = YES;
    [self loadMainShellIfReady];
  });

  if (getenv("N8GNULL_DIAG") != NULL) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
      [self.webView evaluateJavaScript:
        @"JSON.stringify({ rootLen: (document.getElementById('root') && document.getElementById('root').innerHTML.length) || 0, textLen: (document.body && document.body.innerText.trim().length) || 0, bg: getComputedStyle(document.body).backgroundColor })"
                     completionHandler:^(id res, NSError *err) {
                       [self hostLog:[NSString stringWithFormat:@"dom@4s res=%@ err=%@",
                                               res ?: @"(null)",
                                               err.localizedDescription ?: @"(none)"]];
                     }];
    });
  }
}

- (void)application:(NSApplication *)application openURLs:(NSArray<NSURL *> *)urls {
  (void)application;
  if (!self.pendingDeepLinks) {
    self.pendingDeepLinks = [NSMutableArray array];
  }
  for (NSURL *u in urls) {
    if (!n8gnullIsDeepLinkURL(u)) continue;
    NSString *s = u.absoluteString ?: @"";
    if (s.length == 0) continue;
    if (self.webLinksReady && self.webView) {
      [self emitEvent:@"app:openUrl" data:@{ @"url": s }];
    } else {
      [self.pendingDeepLinks addObject:s];
    }
  }
  if (self.window) {
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
  }
}

- (void)onSystemAppearanceChanged:(NSNotification *)notification {
  (void)notification;
  dispatch_async(dispatch_get_main_queue(), ^{
    n8gnullApplyWindowThemeChrome(self.window, self.explicitTheme, self.monochromeChrome);
    [self.popouts applyTheme:self.explicitTheme monochrome:self.monochromeChrome];
  });
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
  (void)object;
  (void)change;
  (void)context;
  if ([keyPath isEqualToString:@"effectiveAppearance"]) {
    dispatch_async(dispatch_get_main_queue(), ^{
      n8gnullApplyWindowThemeChrome(self.window, self.explicitTheme, self.monochromeChrome);
      [self.popouts applyTheme:self.explicitTheme monochrome:self.monochromeChrome];
    });
  }
}

- (BOOL)windowShouldClose:(NSWindow *)window {
  if (window != self.window || self.terminating) return YES;
  // Retain WebKit, its document and the connection across a Dock reopen.
  [window orderOut:nil];
  return NO;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
  if (self.attachedToExistingServer || self.serverPid <= 0) return NSTerminateNow;
  if (self.terminating) return NSTerminateLater;
  self.terminating = YES;
  pid_t pid = self.serverPid;
  kill(pid, SIGTERM);
  // The process exit source reaps the child and completes termination. Escalate
  // only if that same, still-unreaped child failed to finish its shutdown.
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if (self.serverPid == pid) kill(pid, SIGKILL);
  });
  return NSTerminateLater;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
  (void)notification;
  [self.popouts closeAll];
  [self.localSession invalidateAndCancel];
  [[NSDistributedNotificationCenter defaultCenter] removeObserver:self];
  if (self.observingAppearance) {
    [NSApp removeObserver:self forKeyPath:@"effectiveAppearance"];
    self.observingAppearance = NO;
  }
  if (self.readyReadSource) {
    dispatch_source_cancel(self.readyReadSource);
    self.readyReadSource = nil;
  }
  if (self.serverExitSource) {
    dispatch_source_cancel(self.serverExitSource);
    self.serverExitSource = nil;
  }
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
  (void)sender;
  return NO;
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
  (void)sender;
  if (!self.terminating && self.window && (!flag || !self.window.isVisible || self.window.isMiniaturized)) {
    if (self.window.isMiniaturized) [self.window deminiaturize:nil];
    [self.window makeKeyAndOrderFront:nil];
    [self syncMacosWindowButtons];
    [NSApp activateIgnoringOtherApps:YES];
  }
  return YES;
}

/* ── Native Child WKWebView Browser Previews ────────────────────────────── */

- (void)emitEvent:(NSString *)type data:(NSDictionary *)data {
  NSDictionary *evt = @{ @"type": type, @"data": data ?: @{} };
  NSData *json = [NSJSONSerialization dataWithJSONObject:evt options:0 error:nil];
  if (!json) return;
  NSString *str = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
  NSString *js = [NSString stringWithFormat:@"window.__scriptcNativeEvent && window.__scriptcNativeEvent(%@);", str];
  dispatch_async(dispatch_get_main_queue(), ^{
    [self.webView evaluateJavaScript:js completionHandler:nil];
  });
}

- (NSRect)cocoaRectFromDom:(NSDictionary *)r {
  CGFloat viewW = self.webView.frame.size.width;
  CGFloat viewH = self.webView.frame.size.height;
  CGFloat vw = [r[@"vw"] doubleValue];
  CGFloat vh = [r[@"vh"] doubleValue];
  CGFloat sx = (vw > 0) ? (viewW / vw) : 1.0;
  CGFloat sy = (vh > 0) ? (viewH / vh) : 1.0;
  CGFloat x = [r[@"x"] doubleValue] * sx;
  CGFloat y = [r[@"y"] doubleValue] * sy;
  CGFloat w = [r[@"width"] doubleValue] * sx;
  CGFloat h = [r[@"height"] doubleValue] * sy;
  return NSMakeRect(x, viewH - y - h, w > 1 ? w : 1, h > 1 ? h : 1);
}

- (NSString *)idForChildWebView:(WKWebView *)wv {
  for (NSString *key in self.childWebViews) {
    if (self.childWebViews[key].webView == wv) return key;
  }
  return nil;
}

- (void)emitChildState:(WKWebView *)wv id:(NSString *)wvId loading:(BOOL)loading {
  [self emitEvent:@"webview:state"
             data:@{
               @"id": wvId ?: @"default",
               @"url": wv.URL.absoluteString ?: @"",
               @"title": wv.title ?: @"",
               @"canGoBack": @(wv.canGoBack),
               @"canGoForward": @(wv.canGoForward),
               @"loading": @(loading),
             }];
}

- (void)sendToChild:(NSString *)tabId channel:(NSString *)channel args:(NSArray *)args {
  ChildWebViewRecord *rec = self.childWebViews[tabId];
  if (!rec || !rec.webView) return;
  NSMutableArray *all = [NSMutableArray arrayWithObject:channel ?: @""];
  if (args) [all addObjectsFromArray:args];
  NSData *json = [NSJSONSerialization dataWithJSONObject:all options:0 error:nil];
  if (!json) return;
  NSString *str = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
  NSString *js = [NSString stringWithFormat:@"window.__t3GuestReceive && window.__t3GuestReceive.apply(null, %@);", str];
  dispatch_async(dispatch_get_main_queue(), ^{
    [rec.webView evaluateJavaScript:js completionHandler:nil];
  });
}

- (void)cancelPendingPickForTab:(NSString *)tabId sendCancel:(BOOL)sendCancel {
  NSNumber *reqId = self.pendingPickReqIds[tabId];
  if (reqId) {
    [self.pendingPickReqIds removeObjectForKey:tabId];
    [self sendReply:@{ @"id": reqId, @"ok": @YES, @"result": [NSNull null] }];
  }
  if (sendCancel) {
    [self sendToChild:tabId channel:@"preview:cancel-pick" args:@[]];
  }
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  NSURL *url = navigationAction.request.URL;
  if (webView == self.webView) {
    // Fail closed until loopback WKContentRuleList is installed: allow only about:blank local shell.
    if (!self.loopbackRuleListInstalled) {
      if ([url.scheme.lowercaseString isEqualToString:@"about"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
      } else {
        [self hostLog:@"Blocked navigation before browsing rules were ready."];
        decisionHandler(WKNavigationActionPolicyCancel);
      }
      return;
    }
    // Only the app document can own the native bridge; subframes stay strictly on the active app origin.
    BOOL embedded = navigationAction.targetFrame && !navigationAction.targetFrame.mainFrame;
    if ([self.popouts allowsAction:navigationAction] ||
        (embedded && n8gnullIsAppSubframeURL(url, self.pendingTargetUrl)) ||
        (navigationAction.targetFrame.mainFrame &&
            (n8gnullIsAppOrigin(url, self.pendingTargetUrl) || [url.absoluteString isEqualToString:@"about:blank"]))) {
      decisionHandler(WKNavigationActionPolicyAllow);
      return;
    }
    if (navigationAction.navigationType == WKNavigationTypeLinkActivated &&
        n8gnullIsSafeExternalURL(url)) {
      [[NSWorkspace sharedWorkspace] openURL:url];
    } else {
      [self hostLog:@"Blocked workspace navigation."];
    }
    decisionHandler(WKNavigationActionPolicyCancel);
    return;
  }

  // Child preview WebViews allow user-initiated http(s)/about/data/blob, never file:/ssh:/smb:.
  NSString *scheme = url.scheme.lowercaseString;
  if ([scheme isEqualToString:@"http"] ||
      [scheme isEqualToString:@"https"] ||
      [scheme isEqualToString:@"about"] ||
      [scheme isEqualToString:@"data"] ||
      [scheme isEqualToString:@"blob"]) {
    decisionHandler(WKNavigationActionPolicyAllow);
    return;
  }
  [self hostLog:@"Blocked unsupported preview URL."];
  decisionHandler(WKNavigationActionPolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
  (void)windowFeatures;
  if (webView == self.webView && [self.popouts allowsAction:navigationAction]) {
    return [self.popouts openWithConfiguration:configuration action:navigationAction];
  }
  NSString *wvId = [self idForChildWebView:webView];
  NSURL *targetUrl = navigationAction.request.URL;
  NSString *url = targetUrl.absoluteString ?: @"";
  BOOL userInitiated = (navigationAction.navigationType == WKNavigationTypeLinkActivated);
  if (wvId && url.length > 0 && n8gnullIsSafeExternalURL(targetUrl)) {
    BOOL bg = (navigationAction.modifierFlags & NSEventModifierFlagCommand) != 0;
    [self emitEvent:@"preview:openLink" data:@{ @"tabId": wvId, @"url": url, @"background": @(bg) }];
  } else if (userInitiated && n8gnullIsSafeExternalURL(targetUrl)) {
    [[NSWorkspace sharedWorkspace] openURL:targetUrl];
  } else if (url.length > 0) {
    [self hostLog:@"Blocked unconfirmed popup."];
  }
  return nil;
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
  (void)navigation;
  NSString *wvId = [self idForChildWebView:webView];
  if (wvId) {
    [self cancelPendingPickForTab:wvId sendCancel:NO];
    [self emitChildState:webView id:wvId loading:YES];
  }
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
  (void)navigation;
  if (webView == self.webView) {
    [self hostLog:@"Workspace loaded."];
    return;
  }
  NSString *wvId = [self idForChildWebView:webView];
  if (!wvId) return;
  [self emitChildState:webView id:wvId loading:NO];
  ChildWebViewRecord *rec = self.childWebViews[wvId];
  if (rec && rec.audioMuted) {
    [webView evaluateJavaScript:@"document.querySelectorAll('audio,video').forEach(function(m){m.muted=true;});"
              completionHandler:nil];
  }
  if (self.annotationTheme) {
    [self sendToChild:wvId channel:@"preview:annotation-theme" args:@[ self.annotationTheme ]];
  }
  NSNumber *sendEn = self.annotationSendEnabled[wvId];
  if (sendEn) {
    [self sendToChild:wvId channel:@"preview:annotation-send-enabled" args:@[ sendEn ]];
  }
}

- (void)webView:(WKWebView *)webView
    didFailNavigation:(WKNavigation *)navigation
            withError:(NSError *)error {
  (void)navigation;
  if (webView == self.webView) {
    [self hostLog:[NSString stringWithFormat:@"Workspace navigation failed (%ld).", (long)error.code]];
    return;
  }
  NSString *wvId = [self idForChildWebView:webView];
  if (!wvId || error.code == NSURLErrorCancelled) return;
  [self emitEvent:@"webview:state"
             data:@{
               @"id": wvId,
               @"url": webView.URL.absoluteString ?: @"",
               @"title": webView.title ?: @"Load failed",
               @"canGoBack": @(webView.canGoBack),
               @"canGoForward": @(webView.canGoForward),
               @"loading": @NO,
               @"code": @(error.code),
               @"error": error.localizedDescription ?: @"Navigation failed",
             }];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
  fprintf(stderr, "[n8gnull-webview] webContentProcessDidTerminate (main=%d)\n",
          webView == self.webView ? 1 : 0);
  fflush(stderr);
}

- (void)webView:(WKWebView *)webView
    didFailProvisionalNavigation:(WKNavigation *)navigation
                       withError:(NSError *)error {
  [self webView:webView didFailNavigation:navigation withError:error];
}

- (void)openOrUpdateChildWebView:(NSDictionary *)params {
  NSString *wvId = params[@"id"] ?: @"default";
  NSString *urlStr = params[@"url"];
  NSDictionary *rectDict = params[@"rect"];
  BOOL visible = rectDict[@"visible"] != nil ? [rectDict[@"visible"] boolValue] : YES;
  NSRect nextFrame = [self cocoaRectFromDom:rectDict];

  ChildWebViewRecord *rec = self.childWebViews[wvId];
  if (!rec) {
    NSView *container = [[NSView alloc] initWithFrame:nextFrame];
    container.wantsLayer = YES;
    container.layer.zPosition = 100.0;
    container.layer.cornerRadius = 6.0;
    container.layer.masksToBounds = YES;
    container.autoresizingMask = NSViewNotSizable;

    WKWebViewConfiguration *childCfg = [[WKWebViewConfiguration alloc] init];
    // 3-way WebKit storage isolation: Agent previews use ephemeral nonPersistentDataStore;
    // User interactive previews use a dedicated store isolated from the main n8gnull shell.
    childCfg.websiteDataStore = n8gnullIsAgentPreviewTabId(wvId)
                                    ? n8gnullAgentPreviewDataStore()
                                    : n8gnullUserPreviewDataStore();
    WKUserContentController *childUcc = childCfg.userContentController;
    [childUcc addScriptMessageHandler:self name:@"t3Guest"];
    if (self.previewGuestScript.length > 0) {
      WKUserScript *guestScript = [[WKUserScript alloc]
            initWithSource:self.previewGuestScript
             injectionTime:WKUserScriptInjectionTimeAtDocumentStart
          forMainFrameOnly:YES];
      [childUcc addUserScript:guestScript];
    }

    WKWebView *child = [[WKWebView alloc] initWithFrame:container.bounds configuration:childCfg];
    child.navigationDelegate = self;
    child.UIDelegate = self;
    const char *devToolsEnv = getenv("N8GNULL_DEVTOOLS");
    if (@available(macOS 13.3, *)) {
      child.inspectable = (devToolsEnv && strcmp(devToolsEnv, "1") == 0);
    }
    child.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [container addSubview:child];
    [self.window.contentView addSubview:container positioned:NSWindowAbove relativeTo:self.webView];

    rec = [[ChildWebViewRecord alloc] init];
    rec.container = container;
    rec.webView = child;
    self.childWebViews[wvId] = rec;
  }

  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  rec.container.hidden = !visible;
  if (visible && !NSEqualRects(rec.container.frame, nextFrame)) {
    rec.container.frame = nextFrame;
    rec.webView.frame = rec.container.bounds;
  }
  [CATransaction commit];

  if (urlStr.length > 0) {
    NSURL *target = [NSURL URLWithString:urlStr];
    if (target) [rec.webView loadRequest:[NSURLRequest requestWithURL:target]];
  }
}

- (void)controlChildWebView:(NSDictionary *)params {
  NSString *wvId = params[@"id"] ?: @"default";
  NSString *action = params[@"action"] ?: @"";
  ChildWebViewRecord *rec = self.childWebViews[wvId];
  if (!rec && [action isEqualToString:@"navigate"]) {
    [self openOrUpdateChildWebView:@{
      @"id": wvId,
      @"url": params[@"url"] ?: @"",
      @"rect": @{ @"x": @0, @"y": @0, @"width": @1, @"height": @1, @"vw": @1, @"vh": @1, @"visible": @NO }
    }];
    return;
  }
  if (!rec) return;
  if ([action isEqualToString:@"back"] && rec.webView.canGoBack) [rec.webView goBack];
  else if ([action isEqualToString:@"forward"] && rec.webView.canGoForward) [rec.webView goForward];
  else if ([action isEqualToString:@"reload"]) [rec.webView reload];
  else if ([action isEqualToString:@"hardReload"]) [rec.webView reloadFromOrigin];
  else if ([action isEqualToString:@"stop"]) [rec.webView stopLoading];
  else if ([action isEqualToString:@"shown"]) {
    BOOL vis = [params[@"visible"] boolValue];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    rec.container.hidden = !vis;
    [CATransaction commit];
  } else if ([action isEqualToString:@"zoom"]) {
    double z = [params[@"zoomFactor"] doubleValue];
    if (z >= 0.25 && z <= 5.0) rec.webView.pageZoom = z;
  } else if ([action isEqualToString:@"colorScheme"]) {
    NSString *cs = params[@"colorScheme"] ?: @"system";
    if ([cs isEqualToString:@"dark"]) {
      rec.webView.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    } else if ([cs isEqualToString:@"light"]) {
      rec.webView.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
    } else {
      rec.webView.appearance = nil;
    }
  } else if ([action isEqualToString:@"audioMuted"]) {
    BOOL muted = [params[@"muted"] boolValue];
    rec.audioMuted = muted;
    NSString *js = muted
        ? @"document.querySelectorAll('audio,video').forEach(function(m){m.muted=true;});"
        : @"document.querySelectorAll('audio,video').forEach(function(m){m.muted=false;});";
    [rec.webView evaluateJavaScript:js completionHandler:nil];
  } else if ([action isEqualToString:@"devtools"]) {
    if (@available(macOS 13.3, *)) {
      rec.webView.inspectable = YES;
    }
    [self emitChildState:rec.webView id:wvId loading:rec.webView.isLoading];
  } else if ([action isEqualToString:@"navigate"]) {
    NSString *urlStr = params[@"url"] ?: @"";
    NSURL *target = [NSURL URLWithString:urlStr];
    if (target) [rec.webView loadRequest:[NSURLRequest requestWithURL:target]];
  }
}

- (void)closeChildWebView:(NSString *)wvId {
  NSString *key = wvId ?: @"default";
  [self cancelPendingPickForTab:key sendCancel:NO];
  ChildWebViewRecord *rec = self.childWebViews[key];
  if (rec) {
    [rec.webView.configuration.userContentController removeScriptMessageHandlerForName:@"t3Guest"];
    [rec.container removeFromSuperview];
    [self.childWebViews removeObjectForKey:key];
  }
}

- (void)handleGuestMessage:(WKScriptMessage *)message {
  if (!message.frameInfo.isMainFrame) return;
  NSString *tabId = [self idForChildWebView:message.webView];
  if (!tabId || ![message.body isKindOfClass:[NSString class]]) return;
  NSData *raw = [(NSString *)message.body dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *msg = [NSJSONSerialization JSONObjectWithData:raw options:0 error:nil];
  if (![msg isKindOfClass:[NSDictionary class]]) return;

  NSString *channel = msg[@"channel"] ?: @"";
  NSArray *args = [msg[@"args"] isKindOfClass:[NSArray class]] ? msg[@"args"] : @[];

  if ([channel isEqualToString:@"preview:pointer-down"]) {
    self.pointerSeq += 1;
    NSISO8601DateFormatter *iso = [[NSISO8601DateFormatter alloc] init];
    [self emitEvent:@"preview:pointer"
               data:@{
                 @"tabId": tabId,
                 @"phase": @"click",
                 @"x": @0,
                 @"y": @0,
                 @"sequence": @(self.pointerSeq),
                 @"createdAt": [iso stringFromDate:[NSDate date]],
               }];
  } else if ([channel isEqualToString:@"preview:human-input"]) {
    NSDictionary *info = (args.count > 0 && [args[0] isKindOfClass:[NSDictionary class]]) ? args[0] : nil;
    if (info && [info[@"kind"] isEqualToString:@"pointer"]) {
      self.pointerSeq += 1;
      NSISO8601DateFormatter *iso = [[NSISO8601DateFormatter alloc] init];
      [self emitEvent:@"preview:pointer"
                 data:@{
                   @"tabId": tabId,
                   @"phase": @"click",
                   @"x": info[@"x"] ?: @0,
                   @"y": info[@"y"] ?: @0,
                   @"sequence": @(self.pointerSeq),
                   @"createdAt": [iso stringFromDate:[NSDate date]],
                 }];
    }
  } else if ([channel isEqualToString:@"preview:thumb-press"]) {
    NSString *dir = (args.count > 0 && [args[0] isKindOfClass:[NSString class]]) ? args[0] : @"";
    if ([dir isEqualToString:@"back"] && message.webView.canGoBack) [message.webView goBack];
    else if ([dir isEqualToString:@"forward"] && message.webView.canGoForward) [message.webView goForward];
  } else if ([channel isEqualToString:@"preview:annotation-voice-event"]) {
    if (args.count > 0 && [args[0] isKindOfClass:[NSDictionary class]]) {
      [self emitEvent:@"preview:voice" data:@{ @"tabId": tabId, @"event": args[0] }];
    }
  } else if ([channel isEqualToString:@"preview:recording-input"]) {
    if (args.count > 0 && [args[0] isKindOfClass:[NSDictionary class]]) {
      [self emitEvent:@"preview:recordingInput" data:@{ @"tabId": tabId, @"input": args[0] }];
    }
  } else if ([channel isEqualToString:@"preview:element-picked"]) {
    NSNumber *reqId = self.pendingPickReqIds[tabId];
    if (!reqId) return;
    [self.pendingPickReqIds removeObjectForKey:tabId];

    id payloadObj = args.count > 0 ? args[0] : nil;
    if (![payloadObj isKindOfClass:[NSDictionary class]]) {
      [self sendReply:@{ @"id": reqId, @"ok": @YES, @"result": [NSNull null] }];
      return;
    }

    NSDictionary *payload = (NSDictionary *)payloadObj;
    NSDictionary *cropDict = (args.count > 1 && [args[1] isKindOfClass:[NSDictionary class]]) ? args[1] : nil;
    NSString *reqSub = (args.count > 2 && [args[2] isKindOfClass:[NSString class]]) ? args[2] : @"attach";
    BOOL sendEnabled = [self.annotationSendEnabled[tabId] boolValue];
    NSString *submission = ([reqSub isEqualToString:@"send"] && sendEnabled) ? @"send" : @"attach";

    WKWebView *child = message.webView;
    WKSnapshotConfiguration *snapCfg = [[WKSnapshotConfiguration alloc] init];
    CGRect bounds = child.bounds;
    CGRect cropRect = bounds;
    if (cropDict) {
      CGFloat cx = MAX(0.0, [cropDict[@"x"] doubleValue]);
      CGFloat cy = MAX(0.0, [cropDict[@"y"] doubleValue]);
      CGFloat cw = [cropDict[@"width"] doubleValue];
      CGFloat ch = [cropDict[@"height"] doubleValue];
      if (cw > 1.0 && ch > 1.0) {
        CGFloat clampedW = MIN(cw, MAX(1.0, bounds.size.width - cx));
        CGFloat clampedH = MIN(ch, MAX(1.0, bounds.size.height - cy));
        cropRect = CGRectMake(cx, cy, clampedW, clampedH);
        snapCfg.rect = cropRect;
      }
    }

    [child takeSnapshotWithConfiguration:snapCfg
                       completionHandler:^(NSImage *snapshotImage, NSError *error) {
                         [self sendToChild:tabId channel:@"preview:annotation-captured" args:@[]];
                         NSMutableDictionary *mutablePayload = [payload mutableCopy];
                         NSUInteger imgW = 0, imgH = 0;
                         NSData *png = (!error && snapshotImage)
                             ? pngDataFlattenedOntoWhite(snapshotImage, &imgW, &imgH)
                             : nil;
                         if (png.length > 0) {
                           NSString *dataUrl = [NSString stringWithFormat:@"data:image/png;base64,%@",
                                                [png base64EncodedStringWithOptions:0]];
                           mutablePayload[@"screenshot"] = @{
                             @"dataUrl": dataUrl,
                             @"width": @(imgW),
                             @"height": @(imgH),
                             @"cropRect": @{
                               @"x": @(cropRect.origin.x),
                               @"y": @(cropRect.origin.y),
                               @"width": @(cropRect.size.width),
                               @"height": @(cropRect.size.height),
                             },
                           };
                           [self sendReply:@{
                             @"id": reqId,
                             @"ok": @YES,
                             @"result": @{ @"annotation": mutablePayload, @"submission": submission },
                           }];
                         } else {
                           [self sendReply:@{
                             @"id": reqId,
                             @"ok": @YES,
                             @"result": @{
                               @"annotation": mutablePayload,
                               @"submission": submission,
                               @"screenshotFailed": @YES,
                             },
                           }];
                         }
                       }];
  }
}

/* ── IPC Message Handler ────────────────────────────────────────────────── */

- (void)sendReply:(NSDictionary *)reply {
  NSData *replyData = [NSJSONSerialization dataWithJSONObject:reply options:0 error:nil];
  if (!replyData) return;
  NSString *replyJson = [[NSString alloc] initWithData:replyData encoding:NSUTF8StringEncoding];
  NSString *js = [NSString stringWithFormat:@"window.__scriptcNativeReply(%@);", replyJson];
  [self.webView evaluateJavaScript:js completionHandler:nil];
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
  (void)userContentController;
  if ([message.name isEqualToString:@"t3Guest"]) {
    [self handleGuestMessage:message];
    return;
  }
  if (message.webView != self.webView || !message.frameInfo.mainFrame ||
      !self.loopbackRuleListInstalled || !n8gnullIsAppOrigin(message.frameInfo.request.URL, self.pendingTargetUrl) ||
      !n8gnullIsAppOrigin(self.webView.URL, self.pendingTargetUrl)) return;
  if (![message.body isKindOfClass:[NSString class]]) return;
  NSData *raw = [(NSString *)message.body dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *req = [NSJSONSerialization JSONObjectWithData:raw options:0 error:nil];
  if (![req isKindOfClass:[NSDictionary class]]) return;

  NSNumber *reqId = req[@"id"] ?: @0;
  NSString *op = req[@"op"] ?: @"";
  NSMutableDictionary *reply = [NSMutableDictionary dictionaryWithObjectsAndKeys:
                                                        reqId, @"id", @YES, @"ok", nil];

  if ([op isEqualToString:@"auth.getBearerToken"]) {
    [self requestBearerToken:^(NSString *token) {
      if (token.length > 0) {
        reply[@"result"] = token;
      } else {
        reply[@"ok"] = @NO;
        reply[@"error"] = @"Could not connect to the local server.";
      }
      [self sendReply:reply];
    }];
    return;
  } else if ([op isEqualToString:@"window.allowPopout"]) {
    [self.popouts allowName:req[@"payload"] completion:^(BOOL allowed) {
      reply[@"ok"] = @(allowed);
      [self sendReply:reply];
    }];
    return;
  } else if ([op isEqualToString:@"window.revealPopout"]) {
    reply[@"ok"] = @([self.popouts revealName:req[@"payload"]]);
  } else if ([op isEqualToString:@"core.normalizeUrl"]) {
    NSString *u = req[@"payload"] ?: @"";
    NSData *d = [u dataUsingEncoding:NSUTF8StringEncoding];
    const uint8_t *outPtr = NULL;
    size_t outLen = 0;
    core_normalize_preview_url((const uint8_t *)d.bytes, d.length, &outPtr, &outLen);
    reply[@"result"] = copyCoreString(outPtr, outLen);
  } else if ([op isEqualToString:@"webview.open"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    if ([p isKindOfClass:[NSDictionary class]]) [self openOrUpdateChildWebView:p];
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"webview.control"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    if ([p isKindOfClass:[NSDictionary class]]) [self controlChildWebView:p];
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"webview.close"]) {
    [self closeChildWebView:req[@"payload"] ?: @"default"];
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"webview.eval"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *wvId = [p isKindOfClass:[NSDictionary class]] ? (p[@"id"] ?: @"default") : @"default";
    NSString *script = [p isKindOfClass:[NSDictionary class]] ? (p[@"script"] ?: @"") : @"";
    ChildWebViewRecord *rec = self.childWebViews[wvId];
    if (!rec || !rec.webView) {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"child webview not found";
      [self sendReply:reply];
      return;
    }
    [rec.webView evaluateJavaScript:script
                  completionHandler:^(id result, NSError *error) {
                    if (error) {
                      reply[@"ok"] = @NO;
                      reply[@"error"] = error.localizedDescription ?: @"eval error";
                    } else {
                      reply[@"result"] = result ? [NSString stringWithFormat:@"%@", result] : @"";
                    }
                    [self sendReply:reply];
                  }];
    return;
  } else if ([op isEqualToString:@"preview.setAnnotationTheme"]) {
    NSString *payload = req[@"payload"] ?: @"";
    id parsed = payload.length > 0
        ? [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil]
        : nil;
    if ([parsed isKindOfClass:[NSDictionary class]]) {
      self.annotationTheme = (NSDictionary *)parsed;
      for (NSString *tabId in self.childWebViews) {
        [self sendToChild:tabId channel:@"preview:annotation-theme" args:@[ self.annotationTheme ]];
      }
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.setAnnotationSendEnabled"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *tabId = [p isKindOfClass:[NSDictionary class]] ? (p[@"tabId"] ?: @"") : @"";
    BOOL enabled = [p isKindOfClass:[NSDictionary class]] ? [p[@"enabled"] boolValue] : NO;
    if (tabId.length > 0) {
      self.annotationSendEnabled[tabId] = @(enabled);
      [self sendToChild:tabId channel:@"preview:annotation-send-enabled" args:@[ @(enabled) ]];
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.updateAnnotationVoice"]) {
    NSString *payload = req[@"payload"] ?: @"";
    NSDictionary *state = payload.length > 0
        ? [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil]
        : nil;
    if ([state isKindOfClass:[NSDictionary class]]) {
      NSString *tabId = state[@"tabId"] ?: @"";
      if (tabId.length > 0) {
        [self sendToChild:tabId channel:@"preview:annotation-voice-state" args:@[ state ]];
      }
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.pickElement"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *tabId = [p isKindOfClass:[NSDictionary class]] ? (p[@"tabId"] ?: @"") : @"";
    id voice = [p isKindOfClass:[NSDictionary class]] ? (p[@"voice"] ?: [NSNull null]) : [NSNull null];
    ChildWebViewRecord *rec = self.childWebViews[tabId];
    if (!rec || !rec.webView) {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"Preview tab is not active";
      [self sendReply:reply];
      return;
    }
    [self cancelPendingPickForTab:tabId sendCancel:YES];
    self.pendingPickReqIds[tabId] = reqId;
    [self.window makeFirstResponder:rec.webView];
    BOOL sendEnabled = [self.annotationSendEnabled[tabId] boolValue];
    id themeArg = self.annotationTheme ?: [NSNull null];
    [self sendToChild:tabId channel:@"preview:start-pick" args:@[ themeArg, @(sendEnabled), voice ]];
    return;
  } else if ([op isEqualToString:@"preview.cancelPickElement"]) {
    NSString *tabId = req[@"payload"] ?: @"";
    if (tabId.length > 0) {
      [self cancelPendingPickForTab:tabId sendCancel:YES];
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.captureScreenshot"]) {
    NSString *tabId = req[@"payload"] ?: @"";
    ChildWebViewRecord *rec = self.childWebViews[tabId];
    if (!rec || !rec.webView) {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"Preview tab not found";
      [self sendReply:reply];
      return;
    }
    [rec.webView takeSnapshotWithConfiguration:nil
                             completionHandler:^(NSImage *image, NSError *error) {
                               NSUInteger w = 0, h = 0;
                               NSData *png = (!error && image)
                                   ? pngDataFlattenedOntoWhite(image, &w, &h)
                                   : nil;
                               if (png.length == 0) {
                                 reply[@"ok"] = @NO;
                                 reply[@"error"] = error.localizedDescription ?: @"Snapshot failed";
                                 [self sendReply:reply];
                                 return;
                               }
                               NSString *artDir = [self.t3HomeDir stringByAppendingPathComponent:@"preview-artifacts"];
                               [[NSFileManager defaultManager] createDirectoryAtPath:artDir
                                                         withIntermediateDirectories:YES
                                                                          attributes:nil
                                                                               error:nil];
                               NSString *artId = [[NSUUID UUID] UUIDString].lowercaseString;
                               NSString *filePath = [artDir stringByAppendingPathComponent:
                                   [NSString stringWithFormat:@"%@.png", artId]];
                               [png writeToFile:filePath atomically:YES];
                               self.artifactPaths[artId] = filePath;
                               NSISO8601DateFormatter *iso = [[NSISO8601DateFormatter alloc] init];
                               reply[@"result"] = @{
                                 @"id": artId,
                                 @"tabId": tabId,
                                 @"path": filePath,
                                 @"mimeType": @"image/png",
                                 @"sizeBytes": @(png.length),
                                 @"createdAt": [iso stringFromDate:[NSDate date]],
                               };
                               [self sendReply:reply];
                             }];
    return;
  } else if ([op isEqualToString:@"preview.readArtifact"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *artId = [p isKindOfClass:[NSDictionary class]] ? (p[@"artifactId"] ?: @"") : @"";
    NSUInteger maxBytes = [p isKindOfClass:[NSDictionary class]] ? [p[@"maxBytes"] unsignedIntegerValue] : 26214400;
    NSString *rawPath = self.artifactPaths[artId];
    if (rawPath.length == 0 && artId.length > 0) {
      rawPath = [[self.t3HomeDir stringByAppendingPathComponent:@"preview-artifacts"]
          stringByAppendingPathComponent:[NSString stringWithFormat:@"%@.png", artId.lastPathComponent]];
    }
    NSString *confinedPath = n8gnullConfinedArtifactPath(self.t3HomeDir, rawPath);
    NSData *data = confinedPath.length > 0 ? [NSData dataWithContentsOfFile:confinedPath] : nil;
    if (!data || data.length > maxBytes) {
      reply[@"ok"] = @NO;
      reply[@"error"] = data ? @"Artifact exceeds maxBytes" : @"Artifact not found or outside preview-artifacts directory";
    } else {
      reply[@"result"] = [data base64EncodedStringWithOptions:0];
    }
  } else if ([op isEqualToString:@"preview.revealArtifact"]) {
    NSString *path = n8gnullConfinedArtifactPath(self.t3HomeDir, req[@"payload"]);
    if (path.length > 0) {
      [[NSWorkspace sharedWorkspace] activateFileViewerSelectingURLs:@[ [NSURL fileURLWithPath:path] ]];
      reply[@"result"] = @"ok";
    } else {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"Artifact path outside preview-artifacts directory";
    }
  } else if ([op isEqualToString:@"preview.copyArtifactToClipboard"]) {
    NSString *path = n8gnullConfinedArtifactPath(self.t3HomeDir, req[@"payload"]);
    NSData *png = path.length > 0 ? [NSData dataWithContentsOfFile:path] : nil;
    if (png.length > 0) {
      NSPasteboard *pb = [NSPasteboard generalPasteboard];
      [pb clearContents];
      [pb setData:png forType:NSPasteboardTypePNG];
      reply[@"result"] = @"ok";
    } else {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"Artifact path outside preview-artifacts directory";
    }
  } else if ([op isEqualToString:@"clipboard.writePng"]) {
    NSString *b64 = req[@"payload"] ?: @"";
    NSData *png = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
    if (png.length > 0) {
      NSPasteboard *pb = [NSPasteboard generalPasteboard];
      [pb clearContents];
      [pb setData:png forType:NSPasteboardTypePNG];
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.findInPage"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *tabId = [p isKindOfClass:[NSDictionary class]] ? (p[@"tabId"] ?: @"") : @"";
    NSString *text = [p isKindOfClass:[NSDictionary class]] ? (p[@"text"] ?: @"") : @"";
    NSDictionary *opts = [p isKindOfClass:[NSDictionary class]] && [p[@"options"] isKindOfClass:[NSDictionary class]] ? p[@"options"] : @{};
    BOOL forward = opts[@"forward"] != nil ? [opts[@"forward"] boolValue] : YES;
    BOOL newSession = opts[@"newSession"] != nil ? [opts[@"newSession"] boolValue] : YES;
    ChildWebViewRecord *rec = self.childWebViews[tabId];
    if (rec && rec.webView && text.length > 0) {
      if (@available(macOS 11.0, *)) {
        WKFindConfiguration *fc = [[WKFindConfiguration alloc] init];
        fc.backwards = !forward;
        fc.caseSensitive = NO;
        fc.wraps = YES;
        [rec.webView findString:text
              withConfiguration:fc
              completionHandler:^(WKFindResult *res) {
                NSData *qJson = [NSJSONSerialization dataWithJSONObject:@[ text ] options:0 error:nil];
                NSString *qArr = qJson ? [[NSString alloc] initWithData:qJson encoding:NSUTF8StringEncoding] : @"[\"\"]";
                NSString *countJs = [NSString stringWithFormat:
                    @"(function(){ var q = (%@)[0].toLowerCase(); if (!q) return 0; var t = (document.body && document.body.innerText || '').toLowerCase(); var c = 0, i = 0; while ((i = t.indexOf(q, i)) !== -1) { c++; i += q.length; } return c; })()",
                    qArr];
                [rec.webView evaluateJavaScript:countJs
                              completionHandler:^(id countRes, NSError *err) {
                                (void)err;
                                NSInteger total = [countRes respondsToSelector:@selector(integerValue)] ? [countRes integerValue] : (res.matchFound ? 1 : 0);
                                if (res.matchFound && total == 0) total = 1;
                                NSInteger cur = [self.findOrdinals[tabId] integerValue];
                                if (!res.matchFound || total == 0) {
                                  cur = 0;
                                } else if (newSession) {
                                  cur = 1;
                                } else {
                                  cur = forward ? ((cur % total) + 1) : (cur <= 1 ? total : cur - 1);
                                }
                                self.findOrdinals[tabId] = @(cur);
                                [self emitEvent:@"preview:findResult"
                                           data:@{
                                             @"tabId": tabId,
                                             @"activeMatchOrdinal": @(cur),
                                             @"matches": @(total),
                                           }];
                              }];
              }];
      }
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.stopFindInPage"]) {
    NSString *tabId = req[@"payload"] ?: @"";
    ChildWebViewRecord *rec = self.childWebViews[tabId];
    self.findOrdinals[tabId] = @0;
    if (rec && rec.webView) {
      [rec.webView evaluateJavaScript:@"window.getSelection && window.getSelection().removeAllRanges();"
                    completionHandler:nil];
    }
    [self emitEvent:@"preview:findResult"
               data:@{ @"tabId": tabId, @"activeMatchOrdinal": @0, @"matches": @0 }];
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"preview.clearCookies"]) {
    NSSet<NSString *> *types = [NSSet setWithObject:WKWebsiteDataTypeCookies];
    [n8gnullUserPreviewDataStore() removeDataOfTypes:types
                                       modifiedSince:[NSDate distantPast]
                                   completionHandler:^{
                                     [self sendReply:reply];
                                   }];
    return;
  } else if ([op isEqualToString:@"preview.clearCache"]) {
    NSSet<NSString *> *types = [NSSet setWithObjects:WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache, nil];
    [n8gnullUserPreviewDataStore() removeDataOfTypes:types
                                       modifiedSince:[NSDate distantPast]
                                   completionHandler:^{
                                     [self sendReply:reply];
                                   }];
    return;
  } else if ([op isEqualToString:@"preview.wipeAllPreviewSessions"]) {
    NSArray<NSString *> *activeTabIds = [self.childWebViews allKeys];
    for (NSString *tabId in activeTabIds) {
      [self closeChildWebView:tabId];
    }
    [self.artifactPaths removeAllObjects];
    [self.findOrdinals removeAllObjects];
    [self.annotationSendEnabled removeAllObjects];
    NSSet<NSString *> *allTypes = [WKWebsiteDataStore allWebsiteDataTypes];
    [n8gnullUserPreviewDataStore() removeDataOfTypes:allTypes
                                       modifiedSince:[NSDate distantPast]
                                   completionHandler:^{
                                     reply[@"result"] = @"ok";
                                     [self sendReply:reply];
                                   }];
    return;
  } else if ([op isEqualToString:@"shell.openExternal"]) {
    NSString *urlStr = req[@"payload"] ?: @"";
    NSURL *u = [NSURL URLWithString:urlStr];
    BOOL opened = n8gnullIsSafeExternalURL(u) ? [[NSWorkspace sharedWorkspace] openURL:u] : NO;
    reply[@"ok"] = @(opened);
    reply[@"result"] = opened ? @"ok" : @"blocked_or_failed";
  } else if ([op isEqualToString:@"window.setTheme"]) {
    NSString *rawPayload = [req[@"payload"] isKindOfClass:[NSString class]] ? req[@"payload"] : @"system";
    NSString *theme = rawPayload;
    BOOL monochrome = YES;
    if ([rawPayload hasPrefix:@"{"]) {
      NSData *rawData = [rawPayload dataUsingEncoding:NSUTF8StringEncoding];
      id parsed = rawData ? [NSJSONSerialization JSONObjectWithData:rawData options:0 error:nil] : nil;
      if ([parsed isKindOfClass:[NSDictionary class]]) {
        NSDictionary *dict = (NSDictionary *)parsed;
        if ([dict[@"theme"] isKindOfClass:[NSString class]]) theme = dict[@"theme"];
        if (dict[@"monochrome"] != nil) monochrome = [dict[@"monochrome"] boolValue];
      }
    }
    self.explicitTheme = ([theme isEqualToString:@"dark"] || [theme isEqualToString:@"light"]) ? theme : nil;
    self.monochromeChrome = monochrome;
    n8gnullApplyWindowThemeChrome(self.window, self.explicitTheme, self.monochromeChrome);
    [self.popouts applyTheme:self.explicitTheme monochrome:self.monochromeChrome];
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"notification.getPermission"]) {
    if ([[NSBundle mainBundle] bundleIdentifier].length == 0) {
      reply[@"result"] = @"granted";
    } else {
      [[UNUserNotificationCenter currentNotificationCenter]
          getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            NSString *perm = @"default";
            if (settings.authorizationStatus == UNAuthorizationStatusAuthorized ||
                settings.authorizationStatus == UNAuthorizationStatusProvisional) {
              perm = @"granted";
            } else if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
              perm = @"denied";
            }
            reply[@"result"] = perm;
            dispatch_async(dispatch_get_main_queue(), ^{ [self sendReply:reply]; });
          }];
      return;
    }
  } else if ([op isEqualToString:@"notification.requestPermission"]) {
    if ([[NSBundle mainBundle] bundleIdentifier].length == 0) {
      reply[@"result"] = @"granted";
    } else {
      UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionBadge | UNAuthorizationOptionSound;
      [[UNUserNotificationCenter currentNotificationCenter]
          requestAuthorizationWithOptions:opts
                        completionHandler:^(BOOL granted, NSError *error) {
                          (void)error;
                          reply[@"result"] = granted ? @"granted" : @"denied";
                          dispatch_async(dispatch_get_main_queue(), ^{ [self sendReply:reply]; });
                        }];
      return;
    }
  } else if ([op isEqualToString:@"notification.show"]) {
    if ([[NSBundle mainBundle] bundleIdentifier].length > 0) {
      NSString *payload = req[@"payload"] ?: @"{}";
      NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
      if ([p isKindOfClass:[NSDictionary class]]) {
        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = [p[@"title"] isKindOfClass:[NSString class]] ? p[@"title"] : @"Notification";
        content.body = [p[@"body"] isKindOfClass:[NSString class]] ? p[@"body"] : @"";
        BOOL silent = [p[@"silent"] respondsToSelector:@selector(boolValue)] ? [p[@"silent"] boolValue] : YES;
        if (!silent) {
          content.sound = [UNNotificationSound defaultSound];
        }
        NSString *ident = ([p[@"tag"] isKindOfClass:[NSString class]] && [p[@"tag"] length] > 0)
            ? p[@"tag"]
            : [[NSUUID UUID] UUIDString];
        UNNotificationRequest *nr = [UNNotificationRequest requestWithIdentifier:ident content:content trigger:nil];
        [[UNUserNotificationCenter currentNotificationCenter] addNotificationRequest:nr withCompletionHandler:nil];
      }
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"notification.close"]) {
    if ([[NSBundle mainBundle] bundleIdentifier].length > 0) {
      NSString *tag = req[@"payload"] ?: @"";
      if (tag.length > 0) {
        [[UNUserNotificationCenter currentNotificationCenter] removeDeliveredNotificationsWithIdentifiers:@[ tag ]];
        [[UNUserNotificationCenter currentNotificationCenter] removePendingNotificationRequestsWithIdentifiers:@[ tag ]];
      }
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"notification.setBadge"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSInteger count = ([p isKindOfClass:[NSDictionary class]] && [p[@"count"] respondsToSelector:@selector(integerValue)])
        ? [p[@"count"] integerValue]
        : 0;
    NSApp.dockTile.badgeLabel = count > 0 ? [NSString stringWithFormat:@"%ld", (long)count] : @"";
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"webLinks.setReady"]) {
    self.webLinksReady = YES;
    if (self.pendingDeepLinks.count > 0) {
      NSArray<NSString *> *queued = [self.pendingDeepLinks copy];
      [self.pendingDeepLinks removeAllObjects];
      for (NSString *u in queued) {
        [self emitEvent:@"app:openUrl" data:@{ @"url": u }];
      }
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"window.reveal"]) {
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"window.startDrag"]) {
    NSEvent *ev = self.webView.lastMouseDownEvent ?: NSApp.currentEvent;
    if (ev && self.window) {
      [self.window performWindowDragWithEvent:ev];
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"window.doubleClickTitlebar"]) {
    NSString *action = [[NSUserDefaults standardUserDefaults] stringForKey:@"AppleActionOnDoubleClick"];
    if ([action isEqualToString:@"Minimize"]) {
      [self.window performMiniaturize:nil];
    } else if (![action isEqualToString:@"None"]) {
      [self.window performZoom:nil];
    }
    reply[@"result"] = @"ok";
  } else if ([op isEqualToString:@"storage.read"]) {
    NSString *fname = n8gnullAllowedStorageFilename(req[@"payload"]);
    if (!fname) {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"storage filename not allowed";
    } else {
      NSString *full = [self.t3HomeDir stringByAppendingPathComponent:fname];
      NSString *content = [NSString stringWithContentsOfFile:full encoding:NSUTF8StringEncoding error:nil];
      reply[@"result"] = content ?: @"";
    }
  } else if ([op isEqualToString:@"storage.write"]) {
    NSString *payload = req[@"payload"] ?: @"{}";
    NSDictionary *p = [NSJSONSerialization JSONObjectWithData:[payload dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
    NSString *fname = n8gnullAllowedStorageFilename(p[@"file"]);
    NSString *content = p[@"content"] ?: @"";
    if (fname.length > 0) {
      NSString *full = [self.t3HomeDir stringByAppendingPathComponent:fname];
      BOOL ok = [content writeToFile:full atomically:YES encoding:NSUTF8StringEncoding error:nil];
      reply[@"ok"] = @(ok);
      reply[@"result"] = ok ? @"ok" : @"write failed";
    } else {
      reply[@"ok"] = @NO;
      reply[@"error"] = @"storage filename not allowed";
    }
  } else if ([op isEqualToString:@"dialog.pickFolder"]) {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = NO;
    panel.canChooseDirectories = YES;
    panel.allowsMultipleSelection = NO;
    [panel beginSheetModalForWindow:self.window
                  completionHandler:^(NSModalResponse resp) {
                    NSMutableDictionary *asyncReply = [NSMutableDictionary
                        dictionaryWithObjectsAndKeys:reqId, @"id", @YES, @"ok", nil];
                    if (resp == NSModalResponseOK && panel.URL != nil) {
                      asyncReply[@"result"] = panel.URL.path ?: @"";
                    } else {
                      asyncReply[@"result"] = @"";
                    }
                    [self sendReply:asyncReply];
                  }];
    return;
  } else {
    reply[@"ok"] = @NO;
    reply[@"error"] = @"unknown op";
  }

  [self sendReply:reply];
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
  (void)center;
  (void)notification;
  completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
  (void)center;
  NSString *ident = response.notification.request.identifier ?: @"";
  dispatch_async(dispatch_get_main_queue(), ^{
    [NSApp activateIgnoringOtherApps:YES];
    [self.window makeKeyAndOrderFront:nil];
    if (ident.length > 0 && self.webView) {
      NSData *json = [NSJSONSerialization dataWithJSONObject:@[ ident ] options:0 error:nil];
      NSString *arr = json ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : @"[\"\"]";
      NSString *js = [NSString stringWithFormat:@"window.__n8gnullNotificationClicked && window.__n8gnullNotificationClicked((%@)[0]);", arr];
      [self.webView evaluateJavaScript:js completionHandler:nil];
    }
  });
  completionHandler();
}

@end

static int runSelfTest(void) {
  const uint8_t *ptr = NULL;
  size_t len = 0;

  const char *act = "{\"kind\":\"server.set_port\",\"port\":4123}";
  core_dispatch_json((const uint8_t *)act, strlen(act), &ptr, &len);
  BOOL dispatchOk = (memmem(ptr, len, "\"serverPort\":4123", 17) != NULL);
  core_reset_results();

  // SC4013 poison-proof test
  const char *poison = "{bad json";
  core_dispatch_json((const uint8_t *)poison, strlen(poison), &ptr, &len);
  BOOL poisonSafe = (memmem(ptr, len, "\"serverPort\":4123", 17) != NULL);
  core_reset_results();

  // Bootstrap JSON test
  const char *h = "127.0.0.1";
  const char *home = "/tmp/t3-test";
  const char *tok = "abc123";
  core_build_backend_bootstrap_json(
      4123.0, (const uint8_t *)h, strlen(h), (const uint8_t *)home, strlen(home),
      (const uint8_t *)tok, strlen(tok), &ptr, &len);
  BOOL bootstrapOk = (memmem(ptr, len, "\"desktopBootstrapToken\":\"abc123\"", 32) != NULL);
  core_reset_results();

  // URL normalization test
  const char *rawUrl = "localhost:5173";
  core_normalize_preview_url((const uint8_t *)rawUrl, strlen(rawUrl), &ptr, &len);
  BOOL urlNormOk = (len == 21 && memcmp(ptr, "http://localhost:5173", 21) == 0);
  core_reset_results();

  BOOL hardeningOk = n8gnullRunHardeningSelfTest();
  BOOL ok = dispatchOk && poisonSafe && bootstrapOk && urlNormOk && hardeningOk;
  printf("{\"ok\":%s,\"abiVersion\":%u,\"buildId\":\"%016llx\",\"dispatchOk\":%s,\"poisonSafe\":%s,\"bootstrapOk\":%s,\"urlNormOk\":%s,\"hardeningOk\":%s}\n",
         ok ? "true" : "false",
         core_abi_version(),
         (unsigned long long)core_build_id(),
         dispatchOk ? "true" : "false",
         poisonSafe ? "true" : "false",
         bootstrapOk ? "true" : "false",
         urlNormOk ? "true" : "false",
         hardeningOk ? "true" : "false");
  return ok ? 0 : 1;
}

int main(int argc, const char *argv[]) {
  core_set_panic_sink(on_core_panic, NULL);
  core_init();

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--self-test") == 0) {
      return runSelfTest();
    }
  }

  @autoreleasepool {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyRegular];
    T3DesktopDelegate *delegate = [[T3DesktopDelegate alloc] init];
    [app setDelegate:delegate];
    [app run];
  }
  return 0;
}
