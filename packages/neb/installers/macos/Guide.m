#import "Guide.h"

// The guide only paints examples. Neither the animation clock nor its drawn
// controls can advance setup. The launcher supplies the real state.
static NSColor *palette(NSColor *light, NSColor *dark) {
    return [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *appearance) {
        NSAppearanceName name = [appearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
        return [name isEqual:NSAppearanceNameDarkAqua] ? dark : light;
    }];
}

static NSColor *accent(void) {
    return palette([NSColor colorWithSRGBRed:.025 green:.40 blue:.32 alpha:1],
                   [NSColor colorWithSRGBRed:.42 green:.9 blue:.75 alpha:1]);
}

static void roundedRect(NSRect rect, CGFloat radius, NSColor *color) {
    [color setFill];
    [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] fill];
}

static void picture(NSImage *image, NSRect rect, CGFloat opacity) {
    [image drawInRect:rect fromRect:NSZeroRect operation:NSCompositingOperationSourceOver
             fraction:opacity respectFlipped:YES hints:nil];
}

static void caption(NSString *text, NSPoint point, CGFloat size, BOOL centered) {
    NSDictionary *style = @{NSFontAttributeName: [NSFont systemFontOfSize:size weight:NSFontWeightMedium],
                            NSForegroundColorAttributeName: NSColor.labelColor};
    if (centered) point.x -= round([text sizeWithAttributes:style].width / 2);
    [text drawAtPoint:point withAttributes:style];
}

static CGFloat ease(CGFloat t) {
    t = MIN(1, MAX(0, t));
    return t * t * (3 - 2 * t);
}

@interface OZGesture : NSView
@property OZGuideStep step;
@property NSTimeInterval elapsed;
@end

@implementation OZGesture {
    NSImage *_folder, *_icon, *_pointer;
}

- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) {
        _folder = [NSWorkspace.sharedWorkspace iconForFile:@"/Applications"];
        _icon = NSApp.applicationIconImage;
        _pointer = NSCursor.arrowCursor.image;
        self.accessibilityElement = YES;
        self.accessibilityRole = NSAccessibilityImageRole;
    }
    return self;
}

- (BOOL)isFlipped { return YES; }

- (void)drawRect:(NSRect)dirtyRect {
    CGFloat width = self.bounds.size.width, t = _elapsed;
    roundedRect(self.bounds, 12, [accent() colorWithAlphaComponent:.08]);
    NSPoint cursor;
    if (_step == OZInstall) {
        CGFloat left = width * .22, right = width - left;
        CGFloat travel = ease((t - 1.25) / 1.75), drop = ease((t - 3.05) / .30);
        CGFloat x = left + (right - left) * travel, y = 43 - 13 * sin(M_PI * travel);
        CGFloat drag = ease((t - 1.1) / .2) * (1 - drop);
        picture(_icon, NSMakeRect(left - 29, 14, 58, 58), 1 - .65 * drag);
        caption(@"Ozwell Control", NSMakePoint(left, 73), 12, YES);
        caption(@"⟶", NSMakePoint(width / 2, 24), 26, YES);
        if (travel > .85) roundedRect(NSMakeRect(right - 39, 10, 78, 65), 10, [accent() colorWithAlphaComponent:.14]);
        picture(_folder, NSMakeRect(right - 32, 10, 64, 64), 1);
        caption(NSLocalizedString(@"Applications", nil), NSMakePoint(right, 73), 12, YES);
        CGFloat size = 48 - 25 * drop;
        picture(_icon, NSMakeRect(x - size / 2, y - size / 2, size, size), drag);
        cursor = NSMakePoint(x + 44 * (1 - ease(t)) + 25 * drop, y + 30 * (1 - ease(t)) + 10 * drop);
    } else {
        BOOL choose = _step == OZChoose;
        CGFloat on = ease((t - 2.12) / .21);
        caption(choose ? NSLocalizedString(@"What would you like to share?", nil) :
                (_step == OZScreen ? NSLocalizedString(@"Screen & System Audio Recording", nil) :
                                    NSLocalizedString(@"Accessibility", nil)), NSMakePoint(19, 11), 13, NO);
        roundedRect(NSMakeRect(13, 36, width - 26, 54), 9, NSColor.controlBackgroundColor);
        NSRect target;
        if (choose) {
            target = NSMakeRect(34, 53, 20, 20);
            roundedRect(target, 5, NSColor.tertiaryLabelColor);
            roundedRect(NSInsetRect(target, 1.3, 1.3), 4, NSColor.controlBackgroundColor);
            if (on > 0) {
                roundedRect(target, 5, NSColor.systemBlueColor);
                NSBezierPath *check = [NSBezierPath bezierPath];
                [check moveToPoint:NSMakePoint(39, 63)];
                [check lineToPoint:NSMakePoint(43, 67)];
                [check lineToPoint:NSMakePoint(50, 59)];
                check.lineWidth = 2.5;
                check.lineCapStyle = NSLineCapStyleRound;
                [NSColor.whiteColor setStroke];
                [check stroke];
            }
            caption(NSLocalizedString(@"Desktop", nil), NSMakePoint(71, 53), 15, NO);
        } else {
            picture(_icon, NSMakeRect(26, 47, 32, 32), 1);
            caption(@"Ozwell Control", NSMakePoint(67, 53), 15, NO);
            target = NSMakeRect(width - 82, 50, 44, 26);
            roundedRect(target, 13, on > .35 ? NSColor.systemBlueColor : NSColor.tertiaryLabelColor);
            roundedRect(NSMakeRect(target.origin.x + 2 + 18 * on, 52, 22, 22), 11, NSColor.whiteColor);
        }
        CGFloat inset = 7 + 4 * sin(M_PI * on);
        NSBezierPath *spot = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(target, -inset, -inset)
                                                            xRadius:20 yRadius:20];
        [accent() setStroke];
        spot.lineWidth = 2.3;
        [spot stroke];
        CGFloat offset = (choose ? 1 : -1) * (1 - ease((t - .45) / 1.45) + ease((t - 2.55) / .9));
        cursor = NSMakePoint(NSMidX(target) + 67 * offset, NSMidY(target) + 12 * fabs(offset));
    }
    CGFloat fade = 1 - ease((t - 3.25) / .35);
    picture(_pointer, NSMakeRect(cursor.x - 2, cursor.y - 2, 26, 26), fade);
}
@end

static NSTextField *textField(CGFloat size, NSFontWeight weight) {
    NSTextField *field = [NSTextField wrappingLabelWithString:@""];
    field.font = [NSFont systemFontOfSize:size weight:weight];
    return field;
}

static NSButton *button(NSString *title, id target, SEL action) {
    NSButton *control = [NSButton buttonWithTitle:title target:target action:action];
    [control sizeToFit];
    return control;
}

static NSStackView *row(NSArray<NSView *> *items) {
    NSStackView *stack = [NSStackView stackViewWithViews:items];
    stack.alignment = NSLayoutAttributeCenterY;
    stack.spacing = 8;
    return stack;
}

static NSView *gap(void) {
    NSView *view = [NSView new];
    [view setContentHuggingPriority:1 forOrientation:NSLayoutConstraintOrientationHorizontal];
    return view;
}

// Keep native text fields for VoiceOver. The badge only supplies contrast.
@interface OZBadge : NSStackView
@end

@implementation OZBadge
- (void)drawRect:(NSRect)dirtyRect {
    NSTextField *field = (NSTextField *)self.arrangedSubviews.firstObject;
    roundedRect(self.bounds, NSHeight(self.bounds) / 2, [field.textColor colorWithAlphaComponent:.11]);
    [super drawRect:dirtyRect];
}
@end

static NSStackView *permission(NSString *symbol, NSString *name, NSTextField *value) {
    NSImageView *image = [NSImageView imageViewWithImage:[NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil]];
    image.contentTintColor = accent();
    [image.widthAnchor constraintEqualToConstant:19].active = YES;
    OZBadge *badge = [OZBadge stackViewWithViews:@[value]];
    badge.edgeInsets = NSEdgeInsetsMake(3, 10, 3, 10);
    [badge.heightAnchor constraintGreaterThanOrEqualToConstant:23].active = YES;
    return row(@[image, [NSTextField labelWithString:name], gap(), badge]);
}

static void setGrant(NSTextField *field, BOOL granted, BOOL reviewing, NSString *purpose) {
    field.stringValue = granted ? NSLocalizedString(@"✓  Granted", nil)
        : reviewing ? NSLocalizedString(@"○  Needed", nil) : purpose;
    NSColor *needed = palette([NSColor colorWithSRGBRed:.53 green:.29 blue:.02 alpha:1], NSColor.systemYellowColor);
    field.textColor = granted ? accent() : reviewing ? needed : NSColor.secondaryLabelColor;
    field.superview.needsDisplay = YES;
}

@interface OZGuide () <NSWindowDelegate>
@end

@implementation OZGuide {
    NSPanel *_panel;
    NSStackView *_stack, *_playback;
    NSTextField *_progress, *_headline, *_body, *_hint, *_screen, *_input;
    OZGesture *_example;
    NSButton *_action, *_skipDesktop, *_pause;
    NSTimer *_timer;
    NSTimeInterval _started;
    BOOL _paused, _initialized, _hasScreen, _hasInput;
    OZGuideStep _step;
}

- (instancetype)init {
    if (!(self = [super init])) return nil;
    _panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 398, 540)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskUtilityWindow
        backing:NSBackingStoreBuffered defer:YES];
    _panel.title = NSLocalizedString(@"Ozwell Control • Setup guide", nil);
    _panel.delegate = self;
    _panel.floatingPanel = YES;
    _panel.hidesOnDeactivate = NO;
    _panel.releasedWhenClosed = NO;
    _panel.movableByWindowBackground = YES;
    _panel.backgroundColor = NSColor.windowBackgroundColor;
    _panel.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace | NSWindowCollectionBehaviorFullScreenAuxiliary;
    _progress = textField(12, NSFontWeightSemibold);
    _progress.textColor = accent();
    _headline = textField(23, NSFontWeightBold);
    _body = textField(15, NSFontWeightRegular);
    _hint = textField(13, NSFontWeightRegular);
    _hint.textColor = NSColor.secondaryLabelColor;
    _screen = textField(13, NSFontWeightSemibold);
    _input = textField(13, NSFontWeightSemibold);
    _example = [[OZGesture alloc] initWithFrame:NSZeroRect];
    [_example.heightAnchor constraintEqualToConstant:103].active = YES;
    _pause = button(NSLocalizedString(@"Pause", nil), self, @selector(toggleAnimation:));
    NSButton *replay = button(NSLocalizedString(@"Replay", nil), self, @selector(replay:));
    replay.keyEquivalent = @"r";
    replay.keyEquivalentModifierMask = NSEventModifierFlagCommand;
    replay.accessibilityLabel = NSLocalizedString(@"Replay example", nil);
    NSTextField *demo = textField(13, NSFontWeightMedium);
    demo.stringValue = NSLocalizedString(@"Illustrated example", nil);
    demo.textColor = NSColor.secondaryLabelColor;
    _playback = row(@[demo, gap(), _pause, replay]);
    _action = button(@"", self, @selector(primaryClicked:));
    _action.bezelColor = [NSColor colorWithSRGBRed:.025 green:.4 blue:.32 alpha:1];
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 260000
    if (@available(macOS 26.0, *)) _action.tintProminence = NSTintProminencePrimary;
#endif
    _skipDesktop = button(NSLocalizedString(@"Skip Desktop", nil), self, @selector(skipClicked:));
    NSBox *separator = [NSBox new];
    separator.boxType = NSBoxSeparator;
    _stack = [NSStackView stackViewWithViews:@[
        _progress, _headline, _body, _example, _playback, separator,
        permission(@"display", NSLocalizedString(@"Screen Recording", nil), _screen),
        permission(@"cursorarrow", NSLocalizedString(@"Accessibility", nil), _input),
        _hint, row(@[gap(), _skipDesktop, _action])
    ]];
    _stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    _stack.alignment = NSLayoutAttributeLeading;
    _stack.spacing = 13;
    [_stack setCustomSpacing:6 afterView:_progress];
    [_stack setCustomSpacing:6 afterView:_example];
    _stack.edgeInsets = NSEdgeInsetsMake(18, 22, 20, 22);
    for (NSView *view in _stack.arrangedSubviews) {
        [view.widthAnchor constraintEqualToConstant:354].active = YES;
        if ([view isKindOfClass:NSTextField.class]) ((NSTextField *)view).preferredMaxLayoutWidth = 354;
    }
    NSScrollView *scroll = [NSScrollView new];
    scroll.drawsBackground = NO;
    scroll.hasVerticalScroller = YES;
    scroll.scrollerStyle = NSScrollerStyleOverlay;
    scroll.documentView = _stack;
    _panel.contentView = scroll;
    [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(motionChanged:)
        name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
    return self;
}

- (void)dealloc {
    [_timer invalidate];
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
}

- (BOOL)isVisible { return _panel.visible; }

- (void)showBeside:(NSWindow *)window {
    if (!_initialized) [self updateStep:OZChoose screen:NO input:NO];
    if (!_panel.visible) {
        NSRect area = NSInsetRect((window.screen ?: NSScreen.mainScreen).visibleFrame, 12, 10);
        NSRect main = window.frame, guide = _panel.frame;
        BOOL right = NSMidX(main) <= NSMidX(area);
        CGFloat x = right ? NSMaxX(area) - guide.size.width : NSMinX(area);
        CGFloat y = MIN(NSMaxY(area) - guide.size.height, MAX(NSMinY(area), NSMidY(main) - guide.size.height / 2));
        if (main.size.width + guide.size.width + 16 <= area.size.width) {
            CGFloat newX = right ? MIN(NSMinX(main), x - main.size.width - 16)
                                 : MAX(NSMinX(main), x + guide.size.width + 16);
            if (newX != NSMinX(main)) [window setFrameOrigin:NSMakePoint(newX, NSMinY(main))];
        }
        [_panel setFrameOrigin:NSMakePoint(x, y)];
        [self resetAnimation];
    }
    [_panel orderFront:nil];
}

- (void)close { [_panel close]; }
- (void)windowWillClose:(NSNotification *)note { [self setPlaying:NO]; }

- (void)primaryClicked:(id)sender { if (_action.enabled && self.primary) self.primary(); }
- (void)skipClicked:(id)sender { if (!_skipDesktop.hidden && self.skip) self.skip(); }

- (void)setPlaying:(BOOL)playing {
    [_timer invalidate];
    _timer = nil;
    if (playing && !_example.hidden) {
        _started = NSProcessInfo.processInfo.systemUptime - _example.elapsed;
        __weak OZGuide *weakSelf = self;
        _timer = [NSTimer scheduledTimerWithTimeInterval:1.0 / 30 repeats:YES block:^(NSTimer *__unused timer) {
            [weakSelf tick];
        }];
    }
    _pause.title = _timer ? NSLocalizedString(@"Pause", nil) : NSLocalizedString(@"Play", nil);
    _pause.accessibilityLabel = _timer ? NSLocalizedString(@"Pause example", nil) : NSLocalizedString(@"Play example", nil);
}

- (void)tick {
    NSTimeInterval elapsed = NSProcessInfo.processInfo.systemUptime - _started;
    _example.elapsed = fmod(elapsed, 4.8);
    _example.needsDisplay = YES;
}

- (void)resetAnimation {
    BOOL still = _paused || NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    _example.elapsed = still ? (_step == OZInstall ? 2.1 : 1.85) : 0;
    _example.needsDisplay = YES;
    [self setPlaying:!still && !_example.hidden];
}

- (void)toggleAnimation:(id)sender { _paused = _timer != nil; [self setPlaying:!_paused]; }
- (void)replay:(id)sender { _paused = NO; _example.elapsed = 0; [self setPlaying:YES]; }
- (void)motionChanged:(NSNotification *)note { if (_panel.visible) [self resetAnimation]; }

- (void)updateStep:(OZGuideStep)step screen:(BOOL)screen input:(BOOL)input {
    if (_initialized && _step == step && _hasScreen == screen && _hasInput == input) return;
    BOOL changed = !_initialized || _step != step;
    _initialized = YES;
    _step = step;
    _hasScreen = screen;
    _hasInput = input;
    _example.step = step;
    _example.hidden = _playback.hidden = step > OZInput;
    _skipDesktop.hidden = step < OZScreen;
    _action.enabled = step != OZChecking;
    setGrant(_screen, screen, step >= OZScreen, NSLocalizedString(@"View screen", nil));
    setGrant(_input, input, step >= OZScreen, NSLocalizedString(@"Control input", nil));
    _progress.stringValue = [NSString localizedStringWithFormat:NSLocalizedString(@"STEP %ld OF 5", nil),
                              (long)MIN(OZVerify, step) + 1];
    switch (step) {
        case OZInstall:
            _headline.stringValue = NSLocalizedString(@"Install the app", nil);
            _body.stringValue = NSLocalizedString(@"Drag Ozwell Control from the disk image into Applications. Open the copy in Applications.", nil);
            _hint.stringValue = NSLocalizedString(@"Keep the disk image open. Select it if asked for your invitation.", nil);
            _action.title = NSLocalizedString(@"Open Applications", nil);
            break;
        case OZChoose:
            _headline.stringValue = NSLocalizedString(@"Choose Desktop", nil);
            _body.stringValue = NSLocalizedString(@"Check the server address, then select Desktop for screen sharing and remote control.", nil);
            _hint.stringValue = NSLocalizedString(@"Shell and Files are separate choices. You can leave both off.", nil);
            _action.title = NSLocalizedString(@"Select Desktop", nil);
            break;
        case OZScreen:
        case OZInput:
            _headline.stringValue = step == OZScreen ? NSLocalizedString(@"Allow screen viewing", nil) : NSLocalizedString(@"Allow remote input", nil);
            _body.stringValue = step == OZScreen
                ? NSLocalizedString(@"Turn on Ozwell Control in Screen & System Audio Recording (or Screen Recording). Viewers can see open windows and notifications.", nil)
                : NSLocalizedString(@"Turn on Ozwell Control under Accessibility. This allows remote clicks, scrolling and typing in your apps.", nil);
            _hint.stringValue = NSLocalizedString(@"In System Settings → Privacy & Security, click + if Ozwell Control is missing. Select it in Applications and click Open. Authenticate or choose Quit & Reopen if asked.", nil);
            _action.title = NSLocalizedString(@"Open Settings", nil);
            break;
        case OZVerify:
        case OZFailed:
            _headline.stringValue = step == OZVerify ? NSLocalizedString(@"Check the screen", nil) : NSLocalizedString(@"Screen check failed", nil);
            _body.stringValue = NSLocalizedString(@"This local test captures one frame and discards it without saving or sending it. Sharing stays off.", nil);
            _hint.stringValue = step == OZVerify
                ? NSLocalizedString(@"Review any additional screen capture request from macOS.", nil)
                : NSLocalizedString(@"Check Screen Recording in Privacy & Security, then try again. If needed, quit and reopen Ozwell Control.", nil);
            _action.title = step == OZVerify ? NSLocalizedString(@"Check screen", nil) : NSLocalizedString(@"Try again", nil);
            break;
        case OZChecking:
            _headline.stringValue = NSLocalizedString(@"Checking screen access…", nil);
            _body.stringValue = NSLocalizedString(@"This check stays on your Mac. Sharing is off.", nil);
            _hint.stringValue = NSLocalizedString(@"Review any screen capture request from macOS.", nil);
            _action.title = NSLocalizedString(@"Checking…", nil);
            break;
        case OZReady:
            _headline.stringValue = NSLocalizedString(@"Ready to share", nil);
            _body.stringValue = NSLocalizedString(@"Your screen check passed. Sharing is off until you choose Start sharing in Ozwell Control.", nil);
            _hint.stringValue = NSLocalizedString(@"The viewer starts with input off. Enable control allows clicks and typing. Use Stop sharing on your Mac to end access.", nil);
            _action.title = NSLocalizedString(@"Done", nil);
            break;
    }
    _example.accessibilityLabel = [NSLocalizedString(@"Illustrated example. ", nil) stringByAppendingString:_body.stringValue];
    if (_panel.visible && changed) [self resetAnimation];
    NSSize size = _stack.fittingSize;
    [_stack setFrameSize:size];
    NSRect area = (_panel.screen ?: NSScreen.mainScreen).visibleFrame;
    size.height = MIN(size.height, area.size.height - 72);
    NSRect frame = [_panel frameRectForContentRect:(NSRect){NSZeroPoint, size}];
    frame.origin = NSMakePoint(NSMinX(_panel.frame), NSMaxY(_panel.frame) - frame.size.height);
    [_panel setFrame:[_panel constrainFrameRect:frame toScreen:_panel.screen] display:YES];
    [_stack scrollPoint:NSMakePoint(0, _stack.isFlipped ? 0 : size.height)];
    if (_panel.visible && changed) {
        NSAccessibilityPostNotificationWithUserInfo(_panel, NSAccessibilityAnnouncementRequestedNotification,
            @{NSAccessibilityAnnouncementKey: _headline.stringValue, NSAccessibilityPriorityKey: @(NSAccessibilityPriorityMedium)});
    }
}
@end
