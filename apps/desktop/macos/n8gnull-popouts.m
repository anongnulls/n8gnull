#import "n8gnull-popouts.h"
#import "n8gnull-hardening.h"

@interface N3ThreadPopouts () <WKUIDelegate, WKNavigationDelegate, NSWindowDelegate>
@property (weak) WKWebView *opener;
@property (strong) NSMutableDictionary<NSString *, NSWindow *> *windows;
@property (copy) NSString *pendingName;
@property (copy) NSString *theme;
@property (assign) BOOL monochrome;
@property (nonatomic, copy) NSURL *targetUrl;
@end

@implementation N3ThreadPopouts

- (instancetype)initWithOpener:(WKWebView *)opener {
  if ((self = [super init])) {
    _opener = opener;
    _windows = [NSMutableDictionary dictionary];
    _monochrome = YES;
  }
  return self;
}

// The bridge authorizes only the next blank document from the main frame.
// WebKit supplies the configuration (including its rule list and data store).
- (void)allowName:(NSString *)name completion:(void (^)(BOOL))completion {
  if (![name isKindOfClass:NSString.class] || name.length > 64 ||
      [name rangeOfString:@"^n8-thread-popout:[0-9]+$" options:NSRegularExpressionSearch].location == NSNotFound ||
      self.windows[name] || self.pendingName) {
    completion(NO);
    return;
  }
  self.pendingName = name;
  completion(YES);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    if ([self.pendingName isEqualToString:name]) self.pendingName = nil;
  });
}

- (BOOL)allowsAction:(WKNavigationAction *)action {
  return self.pendingName && !action.targetFrame && action.sourceFrame.mainFrame &&
         action.sourceFrame.webView == self.opener &&
         [action.request.URL.absoluteString isEqualToString:@"about:blank"];
}

- (WKWebView *)openWithConfiguration:(WKWebViewConfiguration *)configuration
                              action:(WKNavigationAction *)action {
  if (![self allowsAction:action]) return nil;
  NSString *name = self.pendingName;
  self.pendingName = nil;
  NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 800, 720)
      styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
      backing:NSBackingStoreBuffered defer:NO];
  window.delegate = self;
  window.releasedWhenClosed = NO;
  window.titlebarAppearsTransparent = YES;
  window.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
  n8gnullApplyWindowThemeChrome(window, self.theme, self.monochrome);
  WKWebView *view = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:configuration];
  view.navigationDelegate = self;
  view.UIDelegate = self;
  [view setValue:@NO forKey:@"drawsBackground"];
  window.contentView = view;
  self.windows[name] = window;
  [window center];
  [window makeKeyAndOrderFront:nil];
  return view;
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)action
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  BOOL blank = action.targetFrame.mainFrame && [action.request.URL.absoluteString isEqualToString:@"about:blank"];
  BOOL embedded = action.targetFrame && !action.targetFrame.mainFrame &&
                  n8gnullIsAppSubframeURL(action.request.URL, self.targetUrl);
  decisionHandler(blank || embedded ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webViewDidClose:(WKWebView *)webView {
  [webView.window close];
}

- (void)windowWillClose:(NSNotification *)notification {
  [self.windows removeObjectsForKeys:[self.windows allKeysForObject:notification.object]];
}

- (BOOL)revealName:(NSString *)name {
  NSWindow *window = self.windows[name];
  [window makeKeyAndOrderFront:nil];
  return window != nil;
}

- (void)setAppTargetUrl:(nullable NSURL *)url {
  self.targetUrl = url;
}

- (void)applyTheme:(nullable NSString *)explicitTheme monochrome:(BOOL)monochrome {
  self.theme = explicitTheme;
  self.monochrome = monochrome;
  for (NSWindow *window in self.windows.allValues) {
    n8gnullApplyWindowThemeChrome(window, explicitTheme, monochrome);
  }
}

- (void)closeAll {
  self.pendingName = nil;
  for (NSWindow *window in self.windows.allValues) [window close];
}
@end
