#import <AppKit/AppKit.h>

// This process owns consent. Only a verified, private child can serve Neb.
@interface OZDesktopHost : NSObject
@property (readonly) BOOL checking;
@property (readonly) BOOL verified;
@property (readonly, copy) NSString *failure;
@property (readonly, copy) NSString *socketPath;
@property (readonly, copy) NSURL *executable;
@property (copy) void (^changed)(void);
- (void)checkScreen;
- (void)stop;
@end

NSString *OZPrivateDirectory(void);
NSMutableDictionary<NSString *, NSString *> *OZChildEnvironment(void);
