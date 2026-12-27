#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import "DesktopHost.h"
#import "Setup.h"

#define L(text) NSLocalizedString(text, nil)
#import <fcntl.h>
#import <signal.h>
#import <sys/stat.h>
#import <unistd.h>

static NSFileManager *files(void) { return NSFileManager.defaultManager; }

static NSString *home(void) {
    NSString *value = NSProcessInfo.processInfo.environment[@"HOME"];
    return value.isAbsolutePath ? value : NSHomeDirectory();
}

static NSString *sharingPath(void) {
    NSString *setting = NSProcessInfo.processInfo.environment[@"NEB_SHARING_FILE"];
    return setting.isAbsolutePath ? setting : [home() stringByAppendingPathComponent:@".config/nebuchadnezzar/sharing.json"];
}

static NSArray<NSString *> *assetNames(void) { return @[@"desktop", @"shell", @"files"]; }

// Read the one small regular data file outside the sealed app. The image pads
// this slot with spaces after the URL's newline. The daemon expects just the URL.
static NSString *invitationAt(NSURL *folder) {
    NSURL *slot = [folder URLByAppendingPathComponent:@".ozwell-pairing"];
    int fd = open(slot.fileSystemRepresentation, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat info;
    char bytes[2051];
    ssize_t n = -1;
    if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_size <= (off_t)(sizeof(bytes) - 1)) {
        n = read(fd, bytes, sizeof(bytes));
    }
    close(fd);
    if (n <= 0 || n > 2050) return nil;
    NSString *data = [[NSString alloc] initWithBytes:bytes length:(NSUInteger)n encoding:NSASCIIStringEncoding];
    NSString *pattern = @"\\A(https?://(?:[A-Za-z0-9._-]+|\\[[A-Fa-f0-9:]+\\])(?::[0-9]+)?)/pair/[A-Za-z0-9_-]{43}\\n *\\z";
    if (!data || [data rangeOfString:pattern options:NSRegularExpressionSearch].location == NSNotFound) return nil;
    NSString *link = [data substringToIndex:[data rangeOfString:@"\n"].location];
    NSURLComponents *url = [NSURLComponents componentsWithString:link];
    if (!url.host.length || url.port.unsignedIntegerValue > 65535) return nil;
    if ([url.scheme isEqual:@"http"] && ![@[@"localhost", @"127.0.0.1", @"[::1]", @"::1"] containsObject:url.host.lowercaseString]) return nil;
    return link;
}

static NSString *stateFile(void) {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSString *state = env[@"NEB_CONNECTOR_STATE_FILE"];
    if (state.isAbsolutePath) return state;
    NSString *token = env[@"NEB_TOKEN_FILE"];
    NSString *root = token.isAbsolutePath ? token.stringByDeletingLastPathComponent :
        [home() stringByAppendingPathComponent:@".config/nebuchadnezzar"];
    return [root stringByAppendingPathComponent:@"device.json"];
}

static NSString *savedOrigin(void) {
    NSData *data = [NSData dataWithContentsOfFile:stateFile()];
    if (!data) return nil;
    NSDictionary *saved = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![saved isKindOfClass:NSDictionary.class] || ![saved[@"device_id"] isKindOfClass:NSString.class] ||
        ![saved[@"device_id"] length] || ![saved[@"origin"] isKindOfClass:NSString.class]) return nil;
    NSString *origin = saved[@"origin"];
    NSURLComponents *url = [NSURLComponents componentsWithString:origin];
    if (!url.host.length || url.user || url.password || url.path.length || url.query || url.fragment ||
        url.port.unsignedIntegerValue > 65535) return nil;
    if ([url.scheme isEqual:@"https"] || ([url.scheme isEqual:@"http"] &&
        [@[@"localhost", @"127.0.0.1", @"::1", @"[::1]"] containsObject:url.host.lowercaseString])) return origin;
    return nil;
}

static NSTextField *label(NSString *text, CGFloat size, NSFontWeight weight) {
    NSTextField *field = [NSTextField wrappingLabelWithString:text];
    field.font = [NSFont systemFontOfSize:size weight:weight];
    field.selectable = YES;
    field.preferredMaxLayoutWidth = 490;
    return field;
}

static NSStackView *row(NSArray *views) {
    NSStackView *stack = [NSStackView stackViewWithViews:views];
    stack.spacing = 10;
    stack.alignment = NSLayoutAttributeCenterY;
    return stack;
}

static NSView *space(void) {
    NSView *view = [NSView new];
    [view setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationHorizontal];
    return view;
}

static NSBox *separator(void) {
    NSBox *box = [NSBox new];
    box.boxType = NSBoxSeparator;
    return box;
}

@interface ConnectWindow : NSObject <NSApplicationDelegate, NSWindowDelegate>
@end

@implementation ConnectWindow {
    NSWindow *_window;
    NSTextField *_host, *_status, *_access, *_folder;
    NSArray<NSButton *> *_checks;
    NSButton *_connect, *_cancel, *_showGuide, *_chooseDisk;
    NSString *_link, *_origin, *_privateDir, *_stopMessage;
    OZDesktopHost *_desktop;
    OZGuide *_guide;
    OZGuideStep _step;
    NSTask *_task;
    NSTimer *_monitor;
    BOOL _configOK, _busy, _stopping, _quitting, _installing, _screen, _input;
    BOOL _askedScreen, _askedInput;
}

- (void)buildWindow {
    _window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 546, 505)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable
        backing:NSBackingStoreBuffered defer:NO];
    _window.title = @"Ozwell Control";
    _window.delegate = self;
    _window.releasedWhenClosed = NO;
    NSImageView *icon = [NSImageView imageViewWithImage:NSApp.applicationIconImage];
    icon.imageScaling = NSImageScaleProportionallyUpOrDown;
    [icon.widthAnchor constraintEqualToConstant:52].active = YES;
    [icon.heightAnchor constraintEqualToConstant:52].active = YES;
    NSTextField *intro = label(L(@"What would you like to share?"), 22, NSFontWeightBold);
    _host = label(@"", 14, NSFontWeightMedium);
    _host.maximumNumberOfLines = 3;
    _host.lineBreakMode = NSLineBreakByCharWrapping;
    _chooseDisk = [NSButton buttonWithTitle:L(@"Choose invitation disk…") target:self action:@selector(chooseDisk:)];
    NSStackView *server = row(@[_host, space(), _chooseDisk]);
    NSMutableArray *checks = [NSMutableArray array];
    for (NSString *name in @[L(@"Desktop"), L(@"Shell"), L(@"Files")]) {
        NSButton *check = [NSButton checkboxWithTitle:name target:self action:@selector(choiceChanged:)];
        check.font = [NSFont systemFontOfSize:15 weight:NSFontWeightSemibold];
        [check.widthAnchor constraintGreaterThanOrEqualToConstant:104].active = YES;
        [checks addObject:check];
    }
    _checks = [checks copy];
    _folder = label(@"", 13, NSFontWeightRegular);
    _folder.maximumNumberOfLines = 2;
    _folder.lineBreakMode = NSLineBreakByTruncatingMiddle;
    _folder.textColor = NSColor.secondaryLabelColor;
    _access = label(@"", 13, NSFontWeightSemibold);
    _status = label(@"", 14, NSFontWeightRegular);
    _status.maximumNumberOfLines = 4;
    _showGuide = [NSButton buttonWithTitle:L(@"Setup guide") target:self action:@selector(showGuide:)];
    _showGuide.keyEquivalent = @"?";
    _connect = [NSButton buttonWithTitle:L(@"Start sharing") target:self action:@selector(connect:)];
    _connect.bezelColor = [NSColor colorWithSRGBRed:.03 green:.42 blue:.34 alpha:1];
    _cancel = [NSButton buttonWithTitle:L(@"Cancel") target:self action:@selector(cancel:)];
    _cancel.keyEquivalent = @"\033";
    NSStackView *stack = [NSStackView stackViewWithViews:@[
        row(@[icon, intro]), server, separator(),
        row(@[_checks[0], label(L(@"View this screen, click and type in apps."), 14, NSFontWeightRegular)]),
        row(@[_checks[1], label(L(@"Run commands as your user."), 14, NSFontWeightRegular)]),
        row(@[_checks[2], label(L(@"Read and write files in the shared folder."), 14, NSFontWeightRegular)]),
        _folder, separator(), _access, _status, row(@[_showGuide, space(), _cancel, _connect])
    ]];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeLeading;
    stack.spacing = 15;
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [_window.contentView addSubview:stack];
    for (NSView *child in stack.arrangedSubviews) [child.widthAnchor constraintEqualToConstant:490].active = YES;
    [NSLayoutConstraint activateConstraints:@[
        [stack.leadingAnchor constraintEqualToAnchor:_window.contentView.leadingAnchor constant:28],
        [stack.topAnchor constraintEqualToAnchor:_window.contentView.topAnchor constant:20],
        [stack.widthAnchor constraintEqualToConstant:490],
        [_status.heightAnchor constraintGreaterThanOrEqualToConstant:58],
    ]];
    _configOK = [self loadChoices:_folder];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    _desktop = [OZDesktopHost new];
    _guide = [OZGuide new];
    __weak ConnectWindow *weakSelf = self;
    _guide.primary = ^{ [weakSelf guideAction]; };
    _guide.skip = ^{ [weakSelf skipDesktop]; };
    _desktop.changed = ^{ [weakSelf checkAccess]; };
    [self buildWindow];
    NSURL *volume = NSBundle.mainBundle.bundleURL.URLByDeletingLastPathComponent;
    NSNumber *readOnly = nil;
    [volume getResourceValue:&readOnly forKey:NSURLVolumeIsReadOnlyKey error:nil];
    if (readOnly.boolValue) _link = invitationAt(volume);
    _installing = readOnly.boolValue && [files() fileExistsAtPath:[volume.path stringByAppendingPathComponent:@".ozwell-pairing"]];
    _origin = _link ? [_link componentsSeparatedByString:@"/pair/"].firstObject : savedOrigin();
    if (_configOK && !_installing && [NSUserDefaults.standardUserDefaults boolForKey:@"ResumeDesktopSetup"])
        _checks[0].state = NSControlStateValueOn;
    [self checkAccess];
    [_window center];
    [_window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    if (_configOK && (_installing || _origin)) [self showGuide:nil];
    if (_configOK && !_installing && !_origin) [self chooseDisk:nil];
    _monitor = [NSTimer scheduledTimerWithTimeInterval:1 repeats:YES block:^(NSTimer *__unused timer) {
        [weakSelf checkAccess];
    }];
}

- (void)applicationDidBecomeActive:(NSNotification *)note { if (_checks) [self checkAccess]; }

- (void)chooseDisk:(id)sender {
    if (_busy || !_configOK) return;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.directoryURL = [NSURL fileURLWithPath:@"/Volumes"];
    panel.message = L(@"Choose the mounted Ozwell Control disk from Add device. Your invitation stays outside the app.");
    panel.prompt = L(@"Use disk");
    if ([panel runModal] != NSModalResponseOK) return;
    NSString *link = invitationAt(panel.URL);
    if (!link) {
        _status.stringValue = L(@"No valid invitation found. Open a new disk image from Add device, then choose it here.");
        return;
    }
    _link = link;
    _origin = [_link componentsSeparatedByString:@"/pair/"].firstObject;
    [self checkAccess];
    [self explainAccess];
    [self refresh];
    [self showGuide:nil];
}
- (BOOL)loadChoices:(NSTextField *)folder {
    NSError *error = nil;
    NSData *data = [NSData dataWithContentsOfFile:sharingPath() options:0 error:&error];
    NSArray *assets = @[];
    NSString *root = home();
    if (data) {
        NSDictionary *saved = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![saved isKindOfClass:NSDictionary.class] || ![saved[@"version"] isEqual:@1] ||
            ![saved[@"assets"] isKindOfClass:NSArray.class]) goto invalid;
        assets = saved[@"assets"];
        if ([NSSet setWithArray:assets].count != assets.count ||
            ![[NSSet setWithArray:assets] isSubsetOfSet:[NSSet setWithArray:assetNames()]]) goto invalid;
        if (saved[@"fs_root"]) {
            if (![saved[@"fs_root"] isKindOfClass:NSString.class] || ![saved[@"fs_root"] isAbsolutePath]) goto invalid;
            root = saved[@"fs_root"];
        }
    } else if (!(error.code == NSFileReadNoSuchFileError && [error.domain isEqual:NSCocoaErrorDomain])) {
        goto invalid;
    }
    for (NSUInteger i = 0; i < _checks.count; ++i) _checks[i].state = [assets containsObject:assetNames()[i]] ? NSControlStateValueOn : NSControlStateValueOff;
    folder.stringValue = [L(@"Shared folder: ") stringByAppendingString:root];
    folder.toolTip = root;
    return YES;
invalid:
    _status.stringValue = L(@"Could not read your saved sharing settings. Check sharing.json and reopen Ozwell Control.");
    return NO;
}

- (BOOL)wantsDesktop { return _checks[0].state == NSControlStateValueOn; }

- (void)refresh {
    BOOL canEdit = _configOK && !_busy && !_installing;
    BOOL any = NO;
    for (NSButton *box in _checks) {
        box.enabled = canEdit && _origin != nil;
        any |= box.state == NSControlStateValueOn;
    }
    _connect.enabled = canEdit && _origin && (![self wantsDesktop] || _step == OZReady);
    _connect.title = any ? L(@"Start sharing") : L(@"Connect");
    _connect.hidden = _busy || _installing;
    _cancel.title = _busy ? L(@"Stop sharing") : L(@"Cancel");
    _cancel.enabled = !_stopping;
    _showGuide.enabled = !_busy && _configOK && (_origin || _installing);
    _chooseDisk.hidden = _busy || _installing || savedOrigin() != nil;
    _chooseDisk.enabled = canEdit;
    _host.stringValue = _origin ?: L(@"No invitation selected");
    _host.toolTip = _origin;
    _folder.textColor = _checks[2].state == NSControlStateValueOn ? NSColor.labelColor : NSColor.secondaryLabelColor;
    if ([self wantsDesktop] && !_installing) {
        _access.stringValue = [NSString localizedStringWithFormat:L(@"Screen Recording  %@       Accessibility  %@"),
            _screen ? L(@"✓ Granted") : L(@"○ Needed"), _input ? L(@"✓ Granted") : L(@"○ Needed")];
    } else _access.stringValue = L(@"Desktop sharing is off");
    NSView *stack = _window.contentView.subviews.firstObject;
    CGFloat height = MAX(430, ceil(stack.fittingSize.height) + 44);
    if (_window.contentView.frame.size.height != height) [_window setContentSize:NSMakeSize(546, height)];
}

- (void)explainAccess {
    if (!_configOK || _busy) return;
    if (_installing) _status.stringValue = L(@"Drag Ozwell Control to Applications. Quit this copy and open the installed app to continue.");
    else if (!_origin) _status.stringValue = L(@"Open the disk image from Add device, then choose it to confirm the server.");
    else switch (_step) {
        case OZChoose:
            _status.stringValue = (_checks[1].state || _checks[2].state)
                ? L(@"Only the selected resources will be shared. No desktop permissions are needed.")
                : L(@"With all boxes off, Connect shares only device status.");
            break;
        case OZScreen:
        case OZInput: _status.stringValue = L(@"Use the setup guide to grant the missing permissions. You can uncheck Desktop to continue without it."); break;
        case OZVerify: _status.stringValue = L(@"Use Check screen in the setup guide to test one frame locally. Nothing is shared yet."); break;
        case OZChecking: _status.stringValue = L(@"Checking access locally. Review any screen capture request from macOS."); break;
        case OZReady: _status.stringValue = L(@"Ready to share. The viewer starts with input off. Choose Start sharing when you’re ready."); break;
        case OZFailed: _status.stringValue = _desktop.failure; break;
        case OZInstall: break;
    }
}

- (void)checkAccess {
    BOOL requested = _configOK && _origin && !_installing && [self wantsDesktop];
    BOOL screen = requested && CGPreflightScreenCaptureAccess();
    BOOL input = requested && AXIsProcessTrusted();
    BOOL changed = screen != _screen || input != _input;
    _screen = screen;
    _input = input;
    if (!screen || !input) {
        if (_desktop.checking || _desktop.verified || _desktop.failure) [_desktop stop];
    }
    OZGuideStep step = _installing ? OZInstall : OZSetupStep(requested, screen, input, _desktop.checking,
                                                              _desktop.verified, _desktop.failure != nil);
    if (_busy && !_stopping && requested && step != OZReady) {
        _stopMessage = _desktop.failure ?: L(@"Desktop permission changed. Sharing stopped. Review your settings before restarting.");
        [self stop];
        return;
    }
    if (_step != step || changed || !_host.stringValue.length) {
        _step = step;
        [self explainAccess];
        [_guide updateStep:step screen:screen input:input];
        [self refresh];
    }
}

- (void)choiceChanged:(id)sender {
    if (sender == _checks[0] && ![self wantsDesktop]) {
        [NSUserDefaults.standardUserDefaults removeObjectForKey:@"ResumeDesktopSetup"];
        [_desktop stop];
        [_guide close];
    }
    [self checkAccess];
    [self explainAccess];
    [self refresh];
    if (sender == _checks[0] && [self wantsDesktop]) [self showGuide:nil];
}

- (void)skipDesktop {
    if (_busy) return;
    _checks[0].state = NSControlStateValueOff;
    [self choiceChanged:_checks[0]];
}

- (void)showGuide:(id)sender {
    if (_busy || !_configOK) return;
    [self checkAccess];
    [_guide updateStep:_step screen:_screen input:_input];
    [_guide showBeside:_window];
}

- (void)guideAction {
    if (_busy || !_configOK) return;
    // Never reinterpret a click on an earlier step as permission to capture.
    OZGuideStep clicked = _step;
    [self checkAccess];
    if (_step != clicked) return;
    switch (clicked) {
        case OZInstall:
            if ([NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:@"/Applications"]]) [NSApp terminate:nil];
            return;
        case OZChoose:
            if (!_origin) return;
            _checks[0].state = NSControlStateValueOn;
            [self choiceChanged:_checks[0]];
            return;
        case OZScreen:
        case OZInput: {
            [NSUserDefaults.standardUserDefaults setBool:YES forKey:@"ResumeDesktopSetup"];
            if (clicked == OZScreen && !_askedScreen) {
                _askedScreen = YES;
                CGRequestScreenCaptureAccess();
            } else if (clicked == OZInput && !_askedInput) {
                _askedInput = YES;
                NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
                AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
            }
            [self checkAccess];
            if (clicked != _step) return;
            NSString *pane = clicked == OZScreen ? @"Privacy_ScreenCapture" : @"Privacy_Accessibility";
            NSURL *url = [NSURL URLWithString:[@"x-apple.systempreferences:com.apple.preference.security?" stringByAppendingString:pane]];
            if (![NSWorkspace.sharedWorkspace openURL:url])
                _status.stringValue = L(@"Open System Settings → Privacy & Security and follow the guide.");
            return;
        }
        case OZVerify:
        case OZFailed:
            [_desktop checkScreen];
            return;
        case OZReady:
            [_guide close];
            [_window makeKeyAndOrderFront:nil];
            return;
        case OZChecking: return;
    }
}

- (void)finish:(NSString *)message {
    [_desktop stop];
    if (_privateDir) [files() removeItemAtPath:_privateDir error:nil];
    _privateDir = nil;
    _busy = NO;
    _stopping = NO;
    [self checkAccess];
    _status.stringValue = _stopMessage ?: message;
    _stopMessage = nil;
    [self refresh];
    if (_quitting) [NSApp replyToApplicationShouldTerminate:YES];
}

// The sealed app contains the runtime, CLI, and dependencies. Launching the
// daemon directly also lets Stop disconnect it before the app quits.
- (void)runNeb:(NSArray *)args output:(void (^)(NSString *))output done:(void (^)(int))done {
    NSTask *task = [NSTask new];
    task.executableURL = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/node"];
    NSString *cli = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"neb/dist/neb/cli.js"];
    task.arguments = [@[cli] arrayByAddingObjectsFromArray:args];
    NSMutableDictionary *env = OZChildEnvironment();
    NSDictionary *parent = NSProcessInfo.processInfo.environment;
    for (NSString *key in @[@"NEB_TOKEN_FILE", @"NEB_DEVICE_NAME", @"NEB_PORT", @"NEB_EMP_FILE"]) {
        if (parent[key]) env[key] = parent[key];
    }
    env[@"NEB_CONNECTOR_STATE_FILE"] = stateFile();
    env[@"NEB_HOST"] = @"127.0.0.1";
    NSString *helpers = task.executableURL.URLByDeletingLastPathComponent.path;
    if (_desktop.verified) {
        env[@"NEB_CUA_APP"] = _desktop.executable.path;
        env[@"NEB_CUA_SOCKET"] = _desktop.socketPath;
    }
    env[@"PATH"] = [NSString stringWithFormat:@"%@:%@", helpers, env[@"PATH"] ?: @"/usr/bin:/bin:/usr/sbin:/sbin"];
    env[@"NEB_LOG_LEVEL"] = @"info"; // Connection state is reported via the CLI's lifecycle events.
    task.environment = env;
    task.currentDirectoryURL = [NSURL fileURLWithPath:_privateDir];
    task.standardInput = NSFileHandle.fileHandleWithNullDevice;
    NSPipe *pipe = output ? [NSPipe pipe] : nil;
    task.standardOutput = pipe ?: NSFileHandle.fileHandleWithNullDevice;
    task.standardError = task.standardOutput;
    dispatch_source_t reader = nil;
    void (^drain)(void) = nil;
    if (pipe) {
        // Read and drain on the same queue as termination. A fast CLI failure
        // may write its only diagnostic immediately before it exits.
        NSFileHandle *handle = pipe.fileHandleForReading;
        int fd = handle.fileDescriptor;
        if (fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK) < 0) { done(-1); return; }
        reader = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, fd, 0, dispatch_get_main_queue());
        NSMutableData *pending = [NSMutableData data];
        NSData *separator = [NSData dataWithBytes:"\n" length:1];
        __block BOOL eof = NO;
        drain = ^{
            if (eof) return;
            char buffer[8192];
            ssize_t length;
            while ((length = read(fd, buffer, sizeof(buffer))) > 0) {
                [pending appendBytes:buffer length:(NSUInteger)length];
                NSRange newline;
                while ((newline = [pending rangeOfData:separator options:0 range:NSMakeRange(0, pending.length)]).location != NSNotFound) {
                    NSData *line = [pending subdataWithRange:NSMakeRange(0, newline.location)];
                    [pending replaceBytesInRange:NSMakeRange(0, NSMaxRange(newline)) withBytes:NULL length:0];
                    NSString *text = [[NSString alloc] initWithData:line encoding:NSUTF8StringEncoding];
                    if (text && !self->_stopping) output(text);
                }
                if (pending.length > 65536) [pending setLength:0];
            }
            if (length == 0) { eof = YES; dispatch_source_cancel(reader); }
        };
        dispatch_source_set_event_handler(reader, drain);
        dispatch_source_set_cancel_handler(reader, ^{ [handle closeFile]; });
        dispatch_resume(reader);
    }
    task.terminationHandler = ^(NSTask *ended) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (reader) { drain(); dispatch_source_cancel(reader); }
            if (self->_task != ended) return;
            self->_task = nil;
            if (self->_stopping) [self finish:L(@"Sharing stopped.")];
            else done(ended.terminationStatus);
        });
    };
    _task = task;
    if (![task launchAndReturnError:nil]) {
        if (reader) dispatch_source_cancel(reader);
        _task = nil;
        done(-1);
    }
}

- (void)connect:(id)sender {
    [self checkAccess];
    if (!_connect.enabled || _busy || _installing || !_origin) return;
    if ([files() fileExistsAtPath:[stateFile() stringByAppendingString:@".lock"]]) {
        _status.stringValue = L(@"Another Neb session may be running. Stop it before connecting this Mac.");
        return;
    }
    _privateDir = OZPrivateDirectory();
    if (!_privateDir) { [self finish:L(@"Could not create a private setup folder.")]; return; }
    _busy = YES;
    [_guide close];
    [NSUserDefaults.standardUserDefaults removeObjectForKey:@"ResumeDesktopSetup"];
    [self refresh];
    if (_link) {
        NSString *path = [_privateDir stringByAppendingPathComponent:@"pairing.txt"];
        if (![_link writeToFile:path atomically:YES encoding:NSUTF8StringEncoding error:nil] ||
            chmod(path.fileSystemRepresentation, 0600) != 0) {
            [self finish:L(@"Could not prepare the invitation.")]; return;
        }
    }
    NSMutableArray *chosen = [NSMutableArray array];
    for (NSUInteger i = 0; i < _checks.count; ++i)
        if (_checks[i].state == NSControlStateValueOn) [chosen addObject:assetNames()[i]];
    NSString *selection = chosen.count ? [chosen componentsJoinedByString:@","] : @"none";
    _status.stringValue = L(@"Saving your sharing choices…");
    [self runNeb:@[@"configure", @"--share", selection, @"--sharing-file", sharingPath()]
       output:nil done:^(int rc) {
        if (rc != 0) { [self finish:L(@"Could not save your sharing choices. Check sharing.json and try again.")]; return; }
        // Pin the active policy to the exact items and folder reviewed here.
        NSString *policy = [self->_privateDir stringByAppendingPathComponent:@"sharing.json"];
        NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"version": @1, @"assets": chosen, @"fs_root": self->_folder.toolTip}
                                                       options:0 error:nil];
        if (![data writeToFile:policy options:NSDataWritingWithoutOverwriting error:nil]) {
            [self finish:L(@"Could not prepare the sharing selections.")]; return;
        }
        [self startDaemon:policy];
    }];
}

- (void)startDaemon:(NSString *)policy {
    [self checkAccess];
    if (!_busy || _stopping) return;
    if ([self wantsDesktop] && !_desktop.verified) { [self finish:L(@"Check screen access again.")]; return; }
    _status.stringValue = L(@"Connecting to the server…");
    __block NSString *failure = L(@"Connection failed. Check the server address and try again.");
    NSString *key = [_privateDir stringByAppendingPathComponent:@"pairing.txt"];
    NSArray *args = @[_link ? @"--pairing-link-file" : @"--orchestrator", _link ? key : _origin, @"--sharing-file", policy];
    [self runNeb:args output:^(NSString *line) {
        if ([line containsString:@"\"event\":\"neb.channel.connected\""]) {
            if (self->_link) [files() removeItemAtPath:key error:nil];
            self->_link = nil;
            self->_status.stringValue = self->_desktop.verified ?
                L(@"Connected. Desktop sharing is on. The viewer can choose Enable control. Use Stop sharing to disconnect.") :
                L(@"Connected. Keep this window open. Stop sharing disconnects this Mac.");
        } else if ([line containsString:@"\"event\":\"neb.channel.disconnected\""]) self->_status.stringValue = L(@"Connection lost. Reconnecting…");
        else if ([line containsString:@"enrollment key is invalid"]) failure = L(@"The invitation expired or was used. Download a fresh disk image from Add device.");
        else if ([line containsString:@"already paired"] || [line containsString:@"different orchestrator"]) failure = L(@"This Mac already has a different registration. Reopen the installed app to use the saved connection.");
        else if ([line containsString:@"EADDRINUSE"] || [line containsString:@"identity is locked"]) failure = L(@"Another Neb session may be running. Stop it before reconnecting.");
        else if ([line containsString:@"EMP"] || [line containsString:@"emergency circuit"]) failure = L(@"The emergency switch is active. Review it before reconnecting.");
    } done:^(int rc) { [self finish:rc == 0 ? L(@"Sharing stopped.") : failure]; }];
}

- (void)stop {
    if (!_busy || _stopping) return;
    _stopping = YES;
    [_desktop stop];
    [self refresh];
    _status.stringValue = L(@"Stopping sharing…");
    NSTask *task = _task;
    if (!task) { [self finish:L(@"Sharing stopped.")]; return; }
    if (!task.running) return;
    pid_t pid = task.processIdentifier;
    kill(getpgid(pid) == pid ? -pid : pid, SIGTERM);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 6 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self->_task == task && task.running) kill(getpgid(pid) == pid ? -pid : pid, SIGKILL);
    });
}

- (void)cancel:(id)sender {
    if (_busy) [self stop];
    else {
        [NSUserDefaults.standardUserDefaults removeObjectForKey:@"ResumeDesktopSetup"];
        [NSApp terminate:nil];
    }
}
- (BOOL)windowShouldClose:(NSWindow *)window { [NSApp terminate:nil]; return NO; }
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    [_monitor invalidate];
    [_guide close];
    [_desktop stop];
    if (!_busy) return NSTerminateNow;
    _quitting = YES;
    [self stop];
    return NSTerminateLater;
}
@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSMenu *menu = [NSMenu new];
        NSMenuItem *appItem = [menu addItemWithTitle:@"" action:nil keyEquivalent:@""];
        NSMenu *appMenu = [NSMenu new];
        [appMenu addItemWithTitle:L(@"Quit Ozwell Control") action:@selector(terminate:) keyEquivalent:@"q"];
        appItem.submenu = appMenu;
        app.mainMenu = menu;
        __attribute__((objc_precise_lifetime)) ConnectWindow *delegate = [ConnectWindow new];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
