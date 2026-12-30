// Offscreen integration test. Compile the actual launcher with in-memory
// substitutes for macOS consent, app launches, the disk picker and defaults.
// No driver, screen capture, network service or GUI automation is involved.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <assert.h>
#import "../DesktopHost.h"

static BOOL screenGranted, inputGranted;
static NSUInteger probes, screenPrompts, inputPrompts;
static NSString *lastSettingsURL, *pictures;
static NSURL *disk;

@interface FakeSettings : NSObject
@end
@implementation FakeSettings
+ (instancetype)sharedWorkspace { return [self new]; }
- (BOOL)openURL:(NSURL *)url {
    assert([url.scheme isEqual:@"x-apple.systempreferences"]);
    lastSettingsURL = url.absoluteString;
    return YES;
}
@end

@interface FakeDefaults : NSObject
@end
@implementation FakeDefaults
+ (NSUserDefaults *)standardUserDefaults { return nil; }
@end

@interface FakePicker : NSObject
@property BOOL canChooseDirectories, canChooseFiles;
@property (copy) NSString *message, *prompt;
@property (copy) NSURL *directoryURL;
@end
@implementation FakePicker
+ (instancetype)openPanel { return [self new]; }
- (NSModalResponse)runModal { return NSModalResponseOK; }
- (NSURL *)URL { return disk; }
@end

#define NSWorkspace FakeSettings
#define NSUserDefaults FakeDefaults
#define NSOpenPanel FakePicker
#define CGPreflightScreenCaptureAccess() (++probes, screenGranted)
#define AXIsProcessTrusted() (++probes, inputGranted)
#define CGRequestScreenCaptureAccess() ((void)++screenPrompts)
#define AXIsProcessTrustedWithOptions(options) ((void)(options), (void)++inputPrompts)
#define main launcherMain
#import "../main.m"
#undef main

@interface OZDesktopHost ()
@property BOOL checking, verified;
@property (copy) NSString *failure;
@property NSUInteger checks;
@end
@implementation OZDesktopHost
- (void)stop { self.checking = self.verified = NO; self.failure = nil; }
- (void)checkScreen {
    assert(screenGranted && inputGranted && !self.checking && !self.verified);
    self.checks++;
    self.failure = nil;
    self.checking = YES;
    self.changed();
}
- (void)complete:(BOOL)ok {
    assert(self.checking);
    self.checking = NO;
    self.verified = ok;
    self.failure = ok ? nil : @"Simulated local capture failure";
    self.changed();
}
@end

NSString *OZPrivateDirectory(void) {
    NSString *path = [home() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    assert([files() createDirectoryAtPath:path withIntermediateDirectories:NO attributes:nil error:nil]);
    return path;
}

NSMutableDictionary *OZChildEnvironment(void) { abort(); } // runNeb must never spawn a real process.

@interface TestGuide : OZGuide
@property NSUInteger presentations;
@end
@implementation TestGuide
- (void)showBeside:(NSWindow *)window { self.presentations++; }
@end

@interface TestWindow : ConnectWindow
@property NSUInteger starts, saves;
@property BOOL revokeDuringSave;
@property (copy) NSArray *assets;
@end
@implementation TestWindow
- (void)runNeb:(NSArray *)args output:(void (^)(NSString *))output done:(void (^)(int))done {
    if ([args.firstObject isEqual:@"configure"]) {
        self.saves++;
        if (self.revokeDuringSave) inputGranted = NO;
        done(0);
        return;
    }
    NSData *data = [NSData dataWithContentsOfFile:args.lastObject];
    self.assets = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil][@"assets"];
    assert(self.assets);
    if ([self.assets containsObject:@"desktop"]) {
        OZDesktopHost *host = [self valueForKey:@"desktop"];
        assert(screenGranted && inputGranted && host.verified);
    }
    self.starts++;
    output(@"{\"event\":\"neb.channel.connected\"}");
}
@end

// Render the view tree itself, never the physical display or another window.
static void render(NSWindow *window, NSString *name) {
    NSView *view = window.contentView;
    [view layoutSubtreeIfNeeded];
    assert(!window.visible && view.bounds.size.width > 300 && view.bounds.size.height >= 200);
    NSBitmapImageRep *rep = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
    [view cacheDisplayInRect:view.bounds toBitmapImageRep:rep];
    assert(rep.pixelsWide && rep.pixelsHigh);
    if (!pictures.length) return;
    [NSGraphicsContext saveGraphicsState];
    NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
    [NSColor.windowBackgroundColor setFill];
    NSRectFillUsingOperation(NSMakeRect(0, 0, rep.pixelsWide, rep.pixelsHigh), NSCompositingOperationDestinationOver);
    [NSGraphicsContext restoreGraphicsState];
    NSData *data = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    assert([data writeToFile:[pictures stringByAppendingPathComponent:name] atomically:YES]);
}

static void inspect(TestWindow *app, OZGuideStep expected, NSString *name) {
    TestGuide *guide = [app valueForKey:@"guide"];
    assert([[app valueForKey:@"step"] integerValue] == expected);
    assert([[guide valueForKey:@"step"] integerValue] == expected);
    NSWindow *window = [app valueForKey:@"window"];
    [app refresh];
    render(window, [name stringByAppendingString:@"-main.png"]);
    // Keep the gesture at a reproducible point in each optional preview.
    NSView *illustration = [guide valueForKey:@"example"];
    [illustration setValue:@(expected == OZInstall ? 2.15 : 1.85) forKey:@"elapsed"];
    render([guide valueForKey:@"panel"], [name stringByAppendingString:@"-guide.png"]);
    NSView *view = window.contentView;
    for (NSString *key in @[@"host", @"showGuide", @"cancel", @"status", @"access", @"connect"]) {
        NSView *item = [app valueForKey:key];
        if (item.hidden) continue;
        NSRect rect = [item convertRect:item.bounds toView:view];
        assert(rect.size.width > 30 && rect.size.height > 10 && NSContainsRect(view.bounds, rect));
    }
    NSButton *button = [guide valueForKey:@"action"];
    assert(button.enabled == (expected != OZChecking));
    assert([[guide valueForKey:@"skipDesktop"] isHidden] == (expected < OZScreen));
    assert([[guide valueForKey:@"example"] isHidden] == (expected > OZInput));
    NSButton *start = [app valueForKey:@"connect"];
    if (expected != OZReady && expected != OZChoose) {
        assert(!start.enabled);
        NSUInteger before = app.saves;
        [app connect:nil];
        assert(app.saves == before);
    }
}

static TestWindow *fixture(BOOL installer) {
    TestWindow *app = [TestWindow new];
    TestGuide *guide = [TestGuide new];
    OZDesktopHost *host = [OZDesktopHost new];
    __weak TestWindow *weak = app;
    guide.primary = ^{ [weak guideAction]; };
    guide.skip = ^{ [weak skipDesktop]; };
    host.changed = ^{ [weak checkAccess]; };
    [app setValue:guide forKey:@"guide"];
    [app setValue:host forKey:@"desktop"];
    [app setValue:@(installer) forKey:@"installing"];
    [app buildWindow];
    [app checkAccess];
    return app;
}

static void testSetup(void) {
    // A mounted installer is never a sharing host, even with a valid invitation.
    NSString *key = [@"A" stringByPaddingToLength:43 withString:@"A" startingAtIndex:0];
    NSString *url = [@"https://ozwell.example.org/pair/" stringByAppendingString:key];
    NSURL *slot = [disk URLByAppendingPathComponent:@".ozwell-pairing"];
    assert([[url stringByAppendingString:@"\n     "] writeToURL:slot atomically:YES encoding:NSASCIIStringEncoding error:nil]);
    assert([invitationAt(disk) isEqual:url]);
    // A configured folder is inert when Files is off. It also keeps previews
    // independent of the test runner’s randomized working directory.
    NSString *policy = @"{\"version\":1,\"assets\":[],\"fs_root\":\"/Users/demo/Shared\"}";
    assert([policy writeToFile:sharingPath() atomically:YES encoding:NSUTF8StringEncoding error:nil]);
    TestWindow *installer = fixture(YES);
    [installer setValue:url forKey:@"link"];
    [installer setValue:@"https://ozwell.example.org" forKey:@"origin"];
    inspect(installer, OZInstall, @"install");
    assert(!installer.starts && !probes);

    TestWindow *app = fixture(NO);
    TestGuide *guide = [app valueForKey:@"guide"];
    OZDesktopHost *host = [app valueForKey:@"desktop"];
    NSButton *start = [app valueForKey:@"connect"];
    NSButton *action = [guide valueForKey:@"action"];
    NSButton *skip = [guide valueForKey:@"skipDesktop"];
    NSArray<NSButton *> *boxes = [app valueForKey:@"checks"];
    assert(!start.enabled && !boxes[0].enabled);
    [app connect:nil];
    assert(!app.saves);
    [app chooseDisk:nil];
    assert(start.enabled && boxes[0].enabled && guide.presentations);
    assert([[[app valueForKey:@"host"] stringValue] isEqual:@"https://ozwell.example.org"]);
    assert(!boxes[0].state && !boxes[1].state && !boxes[2].state);
    inspect(app, OZChoose, @"choose");
    assert(!app.starts && !probes && !host.checks);

    // A running session must not be reconfigured or replaced.
    NSString *lock = [stateFile() stringByAppendingString:@".lock"];
    assert([files() createFileAtPath:lock contents:nil attributes:nil]);
    [app connect:nil];
    assert(!app.saves);
    assert([files() removeItemAtPath:lock error:nil]);

    // Desktop unchecked, including a status-only connection, must avoid TCC entirely.
    [app connect:nil];
    assert(app.starts == 1 && app.assets.count == 0);
    [app stop];
    [boxes[1] performClick:nil];
    [app connect:nil];
    assert(app.starts == 2 && [app.assets isEqual:@[@"shell"]]);
    [app stop];
    assert(!probes && !host.checks);

    [boxes[0] performClick:nil];
    assert(!screenPrompts && !inputPrompts && !host.checks);
    [skip performClick:nil];
    assert(!boxes[0].state && boxes[1].state && start.enabled);
    [boxes[1] performClick:nil];
    [action performClick:nil];
    assert(boxes[0].state && !start.enabled);
    inspect(app, OZScreen, @"screen");
    [action performClick:nil];
    [action performClick:nil];
    assert(screenPrompts == 1 && !inputPrompts && [lastSettingsURL hasSuffix:@"?Privacy_ScreenCapture"]);
    screenGranted = YES;
    [app checkAccess];
    inspect(app, OZInput, @"input");
    [action performClick:nil];
    assert(inputPrompts == 1 && [lastSettingsURL hasSuffix:@"?Privacy_Accessibility"]);

    // A stale Open Settings click must not become consent for a capture.
    inputGranted = YES;
    [action performClick:nil];
    assert(!host.checks);
    inspect(app, OZVerify, @"verify");
    [action performClick:nil];
    inspect(app, OZChecking, @"checking");
    [host complete:NO];
    inspect(app, OZFailed, @"failed");
    [action performClick:nil];
    [host complete:YES];
    inspect(app, OZReady, @"ready");
    assert(host.checks == 2 && app.starts == 2 && start.enabled);

    // Invalidate the previous check on revocation, even between refreshes.
    inputGranted = NO;
    [app connect:nil];
    assert(!start.enabled && !host.verified && app.starts == 2);
    inputGranted = YES;
    [app checkAccess];
    assert(!start.enabled);
    [action performClick:nil];
    [host complete:YES];
    app.revokeDuringSave = YES;
    [app connect:nil];
    assert(app.starts == 2 && !host.verified);
    app.revokeDuringSave = NO;
    inputGranted = YES;
    [app checkAccess];
    [action performClick:nil];
    [host complete:YES];
    [app connect:nil];
    assert(app.starts == 3 && [app.assets isEqual:@[@"desktop"]]);
    assert(!start.enabled && !boxes[0].enabled);
    render([app valueForKey:@"window"], @"sharing-main.png");
    screenGranted = NO;
    [app checkAccess];
    assert(!host.verified && !start.enabled && boxes[0].enabled);
    screenGranted = YES;
    [app checkAccess];
    assert(!start.enabled && app.starts == 3);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        assert(argc == 4 && [home() isEqual:@(argv[1])]);
        assert([sharingPath() isEqual:[home() stringByAppendingPathComponent:@"sharing.json"]]);
        assert([stateFile() isEqual:[home() stringByAppendingPathComponent:@"device.json"]]);
        disk = [NSURL fileURLWithPath:home() isDirectory:YES];
        pictures = @(argv[3]);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSApp.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
        NSApp.applicationIconImage = [[NSImage alloc] initWithContentsOfFile:@(argv[2])];
        testSetup();
        puts("Passed native setup, invitation handoff, eight offscreen guide states and sharing gates.");
    }
    return 0;
}
