#import <AppKit/AppKit.h>

typedef NS_ENUM(NSInteger, OZGuideStep) {
    OZInstall, OZChoose, OZScreen, OZInput, OZVerify, OZChecking, OZReady, OZFailed
};

// Presentation only. The launcher owns permission checks and every real action.
@interface OZGuide : NSObject
@property (copy) void (^primary)(void);
@property (copy) void (^skip)(void);
@property (readonly, getter=isVisible) BOOL visible;
- (void)showBeside:(NSWindow *)window;
- (void)close;
- (void)updateStep:(OZGuideStep)step screen:(BOOL)screen input:(BOOL)input;
@end
