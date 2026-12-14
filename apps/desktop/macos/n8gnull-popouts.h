#pragma once

#import <WebKit/WebKit.h>

NS_ASSUME_NONNULL_BEGIN

// Each thread window hosts a blank document drawn by the existing workspace.
@interface N3ThreadPopouts : NSObject
- (instancetype)initWithOpener:(WKWebView *)opener;
- (void)allowName:(NSString *)name completion:(void (^)(BOOL allowed))completion;
- (BOOL)allowsAction:(WKNavigationAction *)action;
- (nullable WKWebView *)openWithConfiguration:(WKWebViewConfiguration *)configuration
                                      action:(WKNavigationAction *)action;
- (BOOL)revealName:(NSString *)name;
- (void)applyTheme:(nullable NSString *)explicitTheme;
- (void)closeAll;
@end

NS_ASSUME_NONNULL_END
