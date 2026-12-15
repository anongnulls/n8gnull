#import "n8gnull-hardening.h"

#import <CommonCrypto/CommonDigest.h>
#import <arpa/inet.h>
#import <errno.h>
#import <poll.h>
#import <sys/socket.h>
#import <fcntl.h>
#import <signal.h>
#import <stdlib.h>
#import <string.h>
#import <sys/stat.h>
#import <unistd.h>

static NSString *const kN8GnullLoopbackRuleId = @"dev.n8gnull.loopback-only-wall.v3";

BOOL n8gnullIsLoopbackURL(NSURL *_Nullable url) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  if ([url.absoluteString isEqualToString:@"about:blank"]) return YES;
  if (url.user || url.password) return NO;
  if (!([scheme isEqualToString:@"http"] ||
        [scheme isEqualToString:@"https"] ||
        [scheme isEqualToString:@"ws"] ||
        [scheme isEqualToString:@"wss"])) {
    return NO;
  }
  NSString *host = url.host.lowercaseString;
  return [host isEqualToString:@"127.0.0.1"] ||
         [host isEqualToString:@"localhost"] ||
         [host isEqualToString:@"::1"] ||
         [host isEqualToString:@"[::1]"];
}

BOOL n8gnullIsSafeExternalURL(NSURL *_Nullable url) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  if (!([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"])) {
    return NO;
  }
  return url.host.length > 0 && !url.user && !url.password;
}

BOOL n8gnullIsAppOrigin(NSURL *_Nullable url, NSURL *_Nullable target) {
  if (!n8gnullIsSafeExternalURL(url) || !n8gnullIsLoopbackURL(url) ||
      !n8gnullIsSafeExternalURL(target) || !n8gnullIsLoopbackURL(target)) return NO;
  if (![url.scheme.lowercaseString isEqualToString:target.scheme.lowercaseString] ||
      ![url.host.lowercaseString isEqualToString:target.host.lowercaseString]) return NO;
  NSInteger defaultPort = [url.scheme.lowercaseString isEqualToString:@"https"] ? 443 : 80;
  NSInteger port = url.port ? url.port.integerValue : defaultPort;
  return port > 0 && port <= 65535 && port == (target.port ? target.port.integerValue : defaultPort);
}

BOOL n8gnullIsAppSubframeURL(NSURL *_Nullable url, NSURL *_Nullable target) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  if ([url.absoluteString isEqualToString:@"about:blank"] ||
      [url.absoluteString isEqualToString:@"about:srcdoc"]) return YES;
  if ([scheme isEqualToString:@"blob"]) {
    NSURL *creator = [NSURL URLWithString:[url.absoluteString substringFromIndex:5]];
    return n8gnullIsAppOrigin(creator, target);
  }
  return n8gnullIsAppOrigin(url, target);
}

BOOL n8gnullIsDeepLinkURL(NSURL *_Nullable url) {
  if (!url) return NO;
  return [url.scheme.lowercaseString isEqualToString:@"n8gnull"];
}

NSString *n8gnullLoopbackContentRuleListJson(void) {
  // Strict default-deny rule list: WebKit's Content Blocker regex subset forbids `|`
  // disjunctions, so each allowed loopback scheme + host gets explicit path (`/`)
  // and end-of-URL (`$`) rules with `(:[0-9]+)?` so userinfo bypasses like
  // `https://localhost:x@evil.com/` or `https://localhost:8080@evil.com/` NEVER match.
  static NSString *const kRulesJson =
      @"["
       "  {\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},"
       "  {\"trigger\":{\"url-filter\":\"^http://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^http://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^https://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^https://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^ws://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^ws://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^wss://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^wss://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^http://localhost(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^http://localhost(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^https://localhost(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^https://localhost(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^ws://localhost(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^ws://localhost(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^wss://localhost(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^wss://localhost(:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^http://\\\\[::1\\\\](:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^http://\\\\[::1\\\\](:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^https://\\\\[::1\\\\](:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^https://\\\\[::1\\\\](:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^ws://\\\\[::1\\\\](:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^ws://\\\\[::1\\\\](:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^wss://\\\\[::1\\\\](:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^wss://\\\\[::1\\\\](:[0-9]+)?$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^about:blank$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^about:srcdoc$\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^data:\",\"resource-type\":[\"image\",\"media\",\"font\"]},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^blob:https?://127\\\\.0\\\\.0\\\\.1(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^blob:https?://localhost(:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}},"
       "  {\"trigger\":{\"url-filter\":\"^blob:https?://\\\\[::1\\\\](:[0-9]+)?/\"},\"action\":{\"type\":\"ignore-previous-rules\"}}"
       "]";
  return kRulesJson;
}

void n8gnullInstallLoopbackContentRuleList(WKUserContentController *ucc,
                                           void (^completion)(BOOL installed)) {
  NSString *rulesJson = n8gnullLoopbackContentRuleListJson();
  NSString *home = n8gnullResolveHomeDir();
  if (!home) {
    completion(NO);
    return;
  }
  NSURL *cache = [NSURL fileURLWithPath:[home stringByAppendingPathComponent:@"caches/webkit-rules"]
                             isDirectory:YES];
  if (![[NSFileManager defaultManager] createDirectoryAtURL:cache
                               withIntermediateDirectories:YES
                                                attributes:@{NSFilePosixPermissions: @0700}
                                                     error:NULL]) {
    completion(NO);
    return;
  }
  WKContentRuleListStore *store = [WKContentRuleListStore storeWithURL:cache];
  [store lookUpContentRuleListForIdentifier:kN8GnullLoopbackRuleId
                          completionHandler:^(WKContentRuleList *cachedList, NSError *lookupErr) {
                            if (cachedList && !lookupErr) {
                              [ucc addContentRuleList:cachedList];
                              if (completion) completion(YES);
                              return;
                            }
                            [store compileContentRuleListForIdentifier:kN8GnullLoopbackRuleId
                                                encodedContentRuleList:rulesJson
                                                     completionHandler:^(WKContentRuleList *list, NSError *error) {
                                                       if (list && !error) {
                                                         [ucc addContentRuleList:list];
                                                         if (completion) completion(YES);
                                                       } else {
                                                         fprintf(stderr,
                                                                 "[n8gnull] failed to compile loopback WKContentRuleList: %s\n",
                                                                 error.localizedDescription.UTF8String ?: "unknown");
                                                         if (completion) completion(NO);
                                                       }
                                                     }];
                          }];
}

// Keep the default profile's existing WebKit data, but never mix profiles selected by HOME.
static NSUUID *profileStoreIdentifier(NSString *identifier) {
  const char *override = getenv("N8GNULL_HOME");
  if (!override || !override[0]) return [[NSUUID alloc] initWithUUIDString:identifier];
  NSString *home = n8gnullResolveHomeDir();
  if (!home) return [NSUUID UUID];
  NSData *input = [[identifier stringByAppendingString:home] dataUsingEncoding:NSUTF8StringEncoding];
  uint8_t bytes[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(input.bytes, (CC_LONG)input.length, bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [[NSUUID alloc] initWithUUIDBytes:bytes];
}

WKWebsiteDataStore *n8gnullMainShellDataStore(void) {
  static WKWebsiteDataStore *store = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    if (@available(macOS 14.0, *)) {
      NSUUID *uuid = profileStoreIdentifier(@"8E7B2C10-4D3A-4E6F-9B01-000000000001");
      store = [WKWebsiteDataStore dataStoreForIdentifier:uuid];
    } else {
      store = [WKWebsiteDataStore nonPersistentDataStore];
    }
  });
  return store;
}

WKWebsiteDataStore *n8gnullUserPreviewDataStore(void) {
  static WKWebsiteDataStore *store = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    if (@available(macOS 14.0, *)) {
      NSUUID *uuid = profileStoreIdentifier(@"8E7B2C10-4D3A-4E6F-9B01-000000000002");
      store = [WKWebsiteDataStore dataStoreForIdentifier:uuid];
    } else {
      store = [WKWebsiteDataStore nonPersistentDataStore];
    }
  });
  return store;
}

WKWebsiteDataStore *n8gnullAgentPreviewDataStore(void) {
  return [WKWebsiteDataStore nonPersistentDataStore];
}

BOOL n8gnullIsAgentPreviewTabId(NSString *_Nullable tabId) {
  if (tabId.length == 0) return NO;
  NSString *lower = tabId.lowercaseString;
  return [lower hasPrefix:@"agent-"] ||
         [lower hasPrefix:@"agent:"] ||
         [lower containsString:@"preview-agent-"];
}

NSString *_Nullable n8gnullAllowedStorageFilename(NSString *_Nullable rawFilename) {
  if (rawFilename.length == 0) return nil;
  NSString *base = rawFilename.lastPathComponent;
  if (![base isEqualToString:rawFilename]) return nil;
  if ([base isEqualToString:@"client-settings.json"] ||
      [base isEqualToString:@"connection-catalog.json"]) {
    return base;
  }
  return nil;
}

NSString *_Nullable n8gnullConfinedArtifactPath(NSString *homeDir, NSString *_Nullable rawPath) {
  if (homeDir.length == 0 || rawPath.length == 0) return nil;
  NSString *artDir = [[homeDir stringByAppendingPathComponent:@"preview-artifacts"]
      stringByStandardizingPath];
  char resolvedDirBuf[PATH_MAX];
  NSString *canonicalDir = artDir;
  if (realpath(artDir.UTF8String, resolvedDirBuf) != NULL) {
    canonicalDir = [NSString stringWithUTF8String:resolvedDirBuf];
  }
  NSString *prefix = [canonicalDir hasSuffix:@"/"]
      ? canonicalDir
      : [canonicalDir stringByAppendingString:@"/"];

  char resolvedTargetBuf[PATH_MAX];
  if (realpath(rawPath.UTF8String, resolvedTargetBuf) == NULL) {
    return nil;
  }
  NSString *canonicalTarget = [NSString stringWithUTF8String:resolvedTargetBuf];
  if (![canonicalTarget hasPrefix:prefix]) {
    return nil;
  }
  struct stat st;
  if (lstat(resolvedTargetBuf, &st) != 0 || !S_ISREG(st.st_mode)) {
    return nil;
  }
  return canonicalTarget;
}

NSColor *n8gnullBackgroundColorForAppearance(NSAppearance *_Nullable appearance) {
  NSAppearance *effective = appearance ?: [NSApp effectiveAppearance];
  NSAppearanceName best = [effective bestMatchFromAppearancesWithNames:@[
    NSAppearanceNameDarkAqua,
    NSAppearanceNameAqua,
  ]];
  if ([best isEqualToString:NSAppearanceNameAqua]) {
    return [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:1.0];
  }
  return [NSColor colorWithSRGBRed:0.0 green:0.0 blue:0.0 alpha:1.0];
}

void n8gnullApplyWindowThemeChrome(NSWindow *window,
                                   NSString *_Nullable explicitTheme,
                                   BOOL monochrome) {
  if (!window) return;
  if ([explicitTheme isEqualToString:@"dark"]) {
    window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
  } else if ([explicitTheme isEqualToString:@"light"]) {
    window.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
  } else {
    window.appearance = nil;
  }
  if (monochrome) {
    window.hasShadow = NO;
    window.animationBehavior = NSWindowAnimationBehaviorNone;
    if ([explicitTheme isEqualToString:@"dark"]) {
      window.backgroundColor = [NSColor colorWithSRGBRed:0.0 green:0.0 blue:0.0 alpha:1.0];
    } else if ([explicitTheme isEqualToString:@"light"]) {
      window.backgroundColor = [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:1.0];
    } else {
      window.backgroundColor = n8gnullBackgroundColorForAppearance(window.effectiveAppearance);
    }
  } else {
    window.hasShadow = YES;
    window.animationBehavior = NSWindowAnimationBehaviorDefault;
    window.backgroundColor = [NSColor windowBackgroundColor];
  }
}

void n8gnullApplyMonochromeWindowChrome(NSWindow *window, NSString *_Nullable explicitTheme) {
  n8gnullApplyWindowThemeChrome(window, explicitTheme, YES);
}

NSString *n8gnullResolveHomeDir(void) {
  const char *envHome = getenv("N8GNULL_HOME");
  NSString *dir = nil;
  if (envHome && envHome[0]) {
    dir = [[NSString stringWithUTF8String:envHome] stringByExpandingTildeInPath];
  } else {
    dir = [NSHomeDirectory() stringByAppendingPathComponent:@".n8gnull"];
  }
  if (!dir.length) return nil;
  NSFileManager *fm = [NSFileManager defaultManager];
  if (!dir.isAbsolutePath) dir = [fm.currentDirectoryPath stringByAppendingPathComponent:dir];
  dir = dir.stringByStandardizingPath;
  if (![fm createDirectoryAtPath:dir withIntermediateDirectories:YES
                      attributes:@{ NSFilePosixPermissions: @0700 } error:NULL]) return nil;
  return dir;
}

int n8gnullOpenDesktopLog(NSString *homeDir, NSString *name) {
  if (!homeDir.isAbsolutePath ||
      !([name isEqualToString:@"desktop-host.log"] || [name isEqualToString:@"desktop-server.log"])) return -1;
  // Use the physical macOS temporary roots without resolving any profile-controlled links.
  if ([homeDir hasPrefix:@"/tmp/"] || [homeDir hasPrefix:@"/var/"]) {
    homeDir = [@"/private" stringByAppendingString:homeDir];
  }
  int dir = open(homeDir.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY);
  if (dir < 0) return -1;
  struct stat st;
  int fd = -1;
  if (fstat(dir, &st) == 0 && st.st_uid == getuid() && !(st.st_mode & 0022)) {
    // Never truncate an existing target. A FIFO must not stall launch before fstat.
    fd = openat(dir, name.fileSystemRepresentation,
                O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | O_NOCTTY, 0600);
  }
  close(dir);
  if (fd < 0) return -1;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_uid != getuid() ||
      st.st_nlink != 1 || (st.st_mode & 07777) != 0600 || fcntl(fd, F_SETFL, O_APPEND) < 0) {
    close(fd);
    return -1;
  }
  return fd;
}

static NSData *_Nullable readOwnerOnly0600RegularFile(NSString *path) {
  int fd = open(path.UTF8String, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (fd < 0) return nil;
  struct stat st;
  if (fstat(fd, &st) != 0) {
    close(fd);
    return nil;
  }
  if (!S_ISREG(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0777) != 0600 || st.st_nlink != 1) {
    close(fd);
    return nil;
  }
  if (st.st_size <= 0 || st.st_size > 65536) {
    close(fd);
    return nil;
  }
  NSMutableData *data = [NSMutableData dataWithLength:(NSUInteger)st.st_size];
  ssize_t n = read(fd, data.mutableBytes, (size_t)st.st_size);
  close(fd);
  if (n != st.st_size) return nil;
  return data;
}

static BOOL isProcessAlive(pid_t pid) {
  if (pid <= 1) return NO;
  if (kill(pid, 0) == 0) return YES;
  return errno == EPERM;
}

// Probe the already-recorded listener directly. No DNS, proxies, HTTP cookies or retry loop.
// Only a successful ticket exchange below confirms a usable session.
static BOOL hasLocalListener(uint16_t port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return NO;
  struct sockaddr_in addr = {
    .sin_len = sizeof(addr), .sin_family = AF_INET, .sin_port = htons(port),
    .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
  };
  BOOL ready = NO;
  if (fcntl(fd, F_SETFL, O_NONBLOCK) == 0) {
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
      ready = YES;
    } else if (errno == EINPROGRESS) {
      struct pollfd wakeup = { .fd = fd, .events = POLLOUT };
      int error = 0;
      socklen_t len = sizeof(error);
      ready = poll(&wakeup, 1, 25) == 1 && (wakeup.revents & POLLOUT) &&
              getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &len) == 0 && error == 0;
    }
  }
  close(fd);
  return ready;
}

N3AttachState n8gnullTryWarmAttach(NSString *homeDir,
                          uint16_t *outPort,
                          NSString *_Nullable *_Nonnull outSigningSeed) {
  if (homeDir.length == 0 || !outPort || !outSigningSeed) return N3AttachAbsent;
  *outPort = 0;
  *outSigningSeed = nil;

  const char *forceFresh = getenv("N8GNULL_NO_ATTACH");
  if (forceFresh && strcmp(forceFresh, "1") == 0) return N3AttachAbsent;

  NSString *userdataDir = [homeDir stringByAppendingPathComponent:@"userdata"];
  NSString *runtimePath = [userdataDir stringByAppendingPathComponent:@"server-runtime.json"];
  NSData *runtimeData = readOwnerOnly0600RegularFile(runtimePath);
  if (!runtimeData) return N3AttachAbsent;
  id runtimeObj = [NSJSONSerialization JSONObjectWithData:runtimeData options:0 error:nil];
  if (![runtimeObj isKindOfClass:[NSDictionary class]]) return N3AttachAbsent;

  NSNumber *pidNum = runtimeObj[@"pid"];
  NSNumber *portNum = runtimeObj[@"port"];
  if (![pidNum isKindOfClass:[NSNumber class]] || ![portNum isKindOfClass:[NSNumber class]]) {
    return N3AttachAbsent;
  }
  pid_t runtimePid = (pid_t)[pidNum integerValue];
  NSInteger portVal = [portNum integerValue];
  if (portVal <= 0 || portVal > 65535 || !isProcessAlive(runtimePid)) {
    return N3AttachAbsent;
  }

  NSString *secretPath = [userdataDir stringByAppendingPathComponent:@"desktop-attach-secret"];
  NSData *secretData = readOwnerOnly0600RegularFile(secretPath);
  if (!secretData) return N3AttachUnavailable;
  id secretObj = [NSJSONSerialization JSONObjectWithData:secretData options:0 error:nil];
  if (![secretObj isKindOfClass:[NSDictionary class]]) return N3AttachUnavailable;

  NSNumber *secretPidNum = secretObj[@"pid"];
  NSString *secretStr = secretObj[@"desktopBootstrapSecret"];
  if (![secretPidNum isKindOfClass:[NSNumber class]] ||
      ![secretStr isKindOfClass:[NSString class]] ||
      secretStr.length != 128 ||
      [secretStr rangeOfCharacterFromSet:
          [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"].invertedSet].location != NSNotFound ||
      (pid_t)[secretPidNum integerValue] != runtimePid) {
    return N3AttachUnavailable;
  }

  if (!hasLocalListener((uint16_t)portVal)) return N3AttachUnavailable;

  *outPort = (uint16_t)portVal;
  *outSigningSeed = secretStr;
  return N3AttachReady;
}

static BOOL selfTestArtifactConfinement(void) {
  NSFileManager *fm = [NSFileManager defaultManager];
  NSString *tmpRoot = [NSTemporaryDirectory()
      stringByAppendingPathComponent:[NSString stringWithFormat:@"n8gnull-selftest-%@",
                                                                [[NSUUID UUID] UUIDString]]];
  NSString *artDir = [tmpRoot stringByAppendingPathComponent:@"preview-artifacts"];
  NSString *okFile = [artDir stringByAppendingPathComponent:@"valid.png"];
  NSString *outsideFile = [tmpRoot stringByAppendingPathComponent:@"outside.txt"];
  NSString *symlinkEscape = [artDir stringByAppendingPathComponent:@"escape.png"];
  NSString *traversalPath = [artDir stringByAppendingPathComponent:@"../outside.txt"];

  BOOL created = [fm createDirectoryAtPath:artDir
               withIntermediateDirectories:YES
                                attributes:nil
                                     error:nil];
  if (!created) return NO;

  [@"png" writeToFile:okFile atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [@"secret" writeToFile:outsideFile atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [fm createSymbolicLinkAtPath:symlinkEscape withDestinationPath:outsideFile error:nil];

  BOOL okValid = (n8gnullConfinedArtifactPath(tmpRoot, okFile) != nil);
  BOOL blockedOutside = (n8gnullConfinedArtifactPath(tmpRoot, outsideFile) == nil);
  BOOL blockedTraversal = (n8gnullConfinedArtifactPath(tmpRoot, traversalPath) == nil);
  BOOL blockedSymlink = (n8gnullConfinedArtifactPath(tmpRoot, symlinkEscape) == nil);

  [fm removeItemAtPath:tmpRoot error:nil];
  return okValid && blockedOutside && blockedTraversal && blockedSymlink;
}

static BOOL selfTestContentRuleList(void) {
  NSString *json = n8gnullLoopbackContentRuleListJson();
  NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
  id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  if (![parsed isKindOfClass:[NSArray class]]) return NO;
  NSArray *rules = (NSArray *)parsed;
  if (rules.count < 20) return NO;

  // Verify rule 0 is default-deny block.
  NSDictionary *first = rules[0];
  if (![first[@"action"][@"type"] isEqualToString:@"block"]) return NO;

  NSMutableArray<NSRegularExpression *> *allowRegexes = [NSMutableArray array];
  for (NSUInteger i = 1; i < rules.count; i++) {
    NSDictionary *r = rules[i];
    NSString *pat = r[@"trigger"][@"url-filter"];
    NSString *act = r[@"action"][@"type"];
    if (![pat isKindOfClass:[NSString class]] || ![act isEqualToString:@"ignore-previous-rules"]) {
      return NO;
    }
    // WebKit Content Blocker forbids `|` disjunctions.
    if ([pat containsString:@"|"]) return NO;
    NSError *reErr = nil;
    NSRegularExpression *re = [NSRegularExpression regularExpressionWithPattern:pat
                                                                        options:0
                                                                          error:&reErr];
    if (!re || reErr) return NO;
    if ([pat isEqualToString:@"^data:"] &&
        ![r[@"trigger"][@"resource-type"] isEqual:@[@"image", @"media", @"font"]]) return NO;
    [allowRegexes addObject:re];
  }

  BOOL (^matchesAnyAllow)(NSString *) = ^BOOL(NSString *u) {
    NSRange full = NSMakeRange(0, u.length);
    for (NSRegularExpression *re in allowRegexes) {
      if ([re firstMatchInString:u options:0 range:full] != nil) return YES;
    }
    return NO;
  };

  BOOL allowedChecks =
      matchesAnyAllow(@"http://127.0.0.1:3773/#/") &&
      matchesAnyAllow(@"http://127.0.0.1") &&
      matchesAnyAllow(@"https://localhost:8443/api") &&
      matchesAnyAllow(@"https://[::1]:3773/") &&
      matchesAnyAllow(@"wss://[::1]:3773/ws") &&
      matchesAnyAllow(@"about:blank") &&
      matchesAnyAllow(@"about:srcdoc") &&
      matchesAnyAllow(@"blob:http://127.0.0.1:4123/abc");

  BOOL blockedChecks =
      !matchesAnyAllow(@"https://example.com/") &&
      !matchesAnyAllow(@"blob:https://example.com/abc") &&
      !matchesAnyAllow(@"about:config") &&
      !matchesAnyAllow(@"https://localhost:x@evil.com/") &&
      !matchesAnyAllow(@"https://localhost:8080@evil.com/") &&
      !matchesAnyAllow(@"https://localhost@evil.com/") &&
      !matchesAnyAllow(@"https://127.0.0.1:x@evil.com/") &&
      !matchesAnyAllow(@"https://127.0.0.1.evil.com/") &&
      !matchesAnyAllow(@"https://[::1]:x@evil.com/");

  if (!allowedChecks || !blockedChecks) return NO;

  // Compile with WebKit's real WKContentRuleListStore compiler.
  __block BOOL finished = NO;
  __block BOOL compiled = NO;
  NSURL *root = [NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES];
  NSURL *storePath = [root URLByAppendingPathComponent:NSUUID.UUID.UUIDString isDirectory:YES];
  if (![NSFileManager.defaultManager createDirectoryAtURL:storePath withIntermediateDirectories:YES
                                                attributes:@{NSFilePosixPermissions: @0700} error:NULL]) return NO;
  [[WKContentRuleListStore storeWithURL:storePath]
      compileContentRuleListForIdentifier:@"dev.n8gnull.loopback-selftest.v3"
                   encodedContentRuleList:json
                        completionHandler:^(WKContentRuleList *list, NSError *error) {
                          compiled = (list != nil && error == nil);
                          finished = YES;
                        }];
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:5.0];
  while (!finished && [deadline timeIntervalSinceNow] > 0) {
    [[NSRunLoop mainRunLoop] runMode:NSDefaultRunLoopMode
                          beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
  }
  [NSFileManager.defaultManager removeItemAtURL:storePath error:NULL];
  return compiled;
}

static BOOL selfTestDesktopLogs(void) {
  NSString *home = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
  if (mkdir(home.fileSystemRepresentation, 0700) != 0) return NO;
  BOOL ok = YES;
  for (NSString *name in @[@"desktop-host.log", @"desktop-server.log"]) {
    NSString *path = [home stringByAppendingPathComponent:name];
    NSString *saved = [path stringByAppendingString:@".saved"];
    const char *entry = path.fileSystemRepresentation;
    const char *target = saved.fileSystemRepresentation;
    BOOL (^rejected)(void) = ^BOOL{
      int fd = n8gnullOpenDesktopLog(home, name);
      if (fd < 0) return YES;
      close(fd);
      return NO;
    };
    for (int i = 0; i < 2; i++) {
      int fd = n8gnullOpenDesktopLog(home, name);
      if (fd < 0) { ok = NO; break; }
      int flags = fcntl(fd, F_GETFL);
      ok = ok && flags >= 0 && (flags & O_APPEND) && !(flags & O_NONBLOCK) &&
           (fcntl(fd, F_GETFD) & FD_CLOEXEC) && write(fd, "a", 1) == 1;
      close(fd);
    }
    ok = ok && rename(entry, target) == 0 &&
         symlink(target, entry) == 0 && rejected() && unlink(entry) == 0 &&
         link(target, entry) == 0 && rejected() && unlink(entry) == 0 &&
         mkfifo(entry, 0600) == 0 && rejected() && unlink(entry) == 0 &&
         rename(target, entry) == 0 && chmod(entry, 0644) == 0 && rejected() &&
         [[NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL]
             isEqualToString:@"aa"];
    if (!ok) break;
  }
  [NSFileManager.defaultManager removeItemAtPath:home error:NULL];
  return ok;
}

BOOL n8gnullRunHardeningSelfTest(void) {
  BOOL loopbackOk =
      n8gnullIsLoopbackURL([NSURL URLWithString:@"http://127.0.0.1:3773/#/"]) &&
      n8gnullIsLoopbackURL([NSURL URLWithString:@"ws://localhost:3773/ws"]) &&
      n8gnullIsLoopbackURL([NSURL URLWithString:@"https://[::1]:3773/"]) &&
      n8gnullIsLoopbackURL([NSURL URLWithString:@"wss://[::1]:3773/ws"]) &&
      n8gnullIsLoopbackURL([NSURL URLWithString:@"about:blank"]) &&
      !n8gnullIsLoopbackURL([NSURL URLWithString:@"https://example.com/"]) &&
      !n8gnullIsLoopbackURL([NSURL URLWithString:@"https://127.0.0.1.evil.test/"]) &&
      !n8gnullIsLoopbackURL([NSURL URLWithString:@"https://localhost:x@evil.com/"]) &&
      !n8gnullIsLoopbackURL([NSURL URLWithString:@"file:///etc/passwd"]);

  NSURL *app = [NSURL URLWithString:@"http://127.0.0.1:4123/"];
  BOOL externalOk =
      n8gnullIsAppOrigin([NSURL URLWithString:@"http://127.0.0.1:4123/other#route"], app) &&
      !n8gnullIsAppOrigin([NSURL URLWithString:@"http://localhost:4123/"], app) &&
      !n8gnullIsAppOrigin([NSURL URLWithString:@"http://127.0.0.1:4124/"], app) &&
      !n8gnullIsAppOrigin([NSURL URLWithString:@"https://127.0.0.1:4123/"], app) &&
      !n8gnullIsAppOrigin([NSURL URLWithString:@"data:text/plain,hello"], app) &&
      n8gnullIsAppSubframeURL([NSURL URLWithString:@"http://127.0.0.1:4123/embed"], app) &&
      n8gnullIsAppSubframeURL([NSURL URLWithString:@"about:blank"], app) &&
      n8gnullIsAppSubframeURL([NSURL URLWithString:@"blob:http://127.0.0.1:4123/abc"], app) &&
      !n8gnullIsAppSubframeURL([NSURL URLWithString:@"data:text/html,test"], app) &&
      !n8gnullIsAppSubframeURL([NSURL URLWithString:@"blob:https://example.com/abc"], app) &&
      !n8gnullIsAppSubframeURL([NSURL URLWithString:@"blob:http://127.0.0.1:9999/abc"], app) &&
      !n8gnullIsAppSubframeURL([NSURL URLWithString:@"http://127.0.0.1:9999/other-service"], app) &&
      !n8gnullIsAppSubframeURL([NSURL URLWithString:@"http://localhost:4123/"], app) &&
      n8gnullIsSafeExternalURL([NSURL URLWithString:@"https://github.com/tenignull/n8gnull"]) &&
      !n8gnullIsSafeExternalURL([NSURL URLWithString:@"file:///Applications/Calculator.app"]) &&
      !n8gnullIsSafeExternalURL([NSURL URLWithString:@"ssh://user@host"]) &&
      !n8gnullIsSafeExternalURL([NSURL URLWithString:@"javascript:alert(1)"]);

  BOOL storageOk =
      n8gnullAllowedStorageFilename(@"client-settings.json") != nil &&
      n8gnullAllowedStorageFilename(@"connection-catalog.json") != nil &&
      n8gnullAllowedStorageFilename(@"vault.key") == nil &&
      n8gnullAllowedStorageFilename(@"../desktop-attach-secret") == nil;

  BOOL agentPartitionOk =
      n8gnullIsAgentPreviewTabId(@"agent-thread-1") &&
      n8gnullIsAgentPreviewTabId(@"temp:n8gnull-preview-agent-123") &&
      !n8gnullIsAgentPreviewTabId(@"user-tab-1");

  BOOL artifactConfinementOk = selfTestArtifactConfinement();
  BOOL contentRuleListOk = selfTestContentRuleList();

  return loopbackOk && externalOk && storageOk && agentPartitionOk &&
         artifactConfinementOk && contentRuleListOk && selfTestDesktopLogs();
}
