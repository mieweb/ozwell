#import "DesktopHost.h"
#import "ScreenCheck.h"
#import <Security/Security.h>
#import <signal.h>
#import <sys/stat.h>
#import <unistd.h>

// Keep the pathname short enough for sockaddr_un and the directory private.
NSString *OZPrivateDirectory(void) {
    char path[] = "/tmp/org.mieweb.ozwell.XXXXXX";
    return mkdtemp(path) ? [NSString stringWithUTF8String:path] : nil;
}

NSMutableDictionary<NSString *, NSString *> *OZChildEnvironment(void) {
    // Do not inherit Node preloads, diagnostic recording, alternative sockets,
    // sharing overrides or permission modes from the shell that launched us.
    NSDictionary *parent = NSProcessInfo.processInfo.environment;
    NSMutableDictionary *env = [NSMutableDictionary dictionary];
    for (NSString *key in @[@"HOME", @"USER", @"LOGNAME", @"TMPDIR", @"LANG", @"LC_ALL", @"__CF_USER_TEXT_ENCODING"]) {
        if (parent[key]) env[key] = parent[key];
    }
    env[@"PATH"] = @"/usr/bin:/bin:/usr/sbin:/sbin";
    return env;
}

static NSString *team(SecStaticCodeRef code) {
    CFDictionaryRef properties = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &properties) != errSecSuccess) return nil;
    NSDictionary *info = CFBridgingRelease(properties);
    return info[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
}

static BOOL verifiedHelper(NSURL *binary) {
    // Match the signed host team as well as the nested identifier. A development
    // build may be ad hoc only when the outer app is also ad hoc.
    SecStaticCodeRef host = NULL, child = NULL;
    SecRequirementRef requirement = NULL;
    NSURL *app = NSBundle.mainBundle.bundleURL;
    if (![binary.URLByResolvingSymlinksInPath.path isEqualToString:
          [app.URLByResolvingSymlinksInPath.path stringByAppendingPathComponent:@"Contents/Helpers/cua-driver"]]) return NO;
    OSStatus rc = SecStaticCodeCreateWithPath((__bridge CFURLRef)app, kSecCSDefaultFlags, &host);
    if (!rc) rc = SecStaticCodeCreateWithPath((__bridge CFURLRef)binary, kSecCSDefaultFlags, &child);
    if (!rc) rc = SecRequirementCreateWithString(CFSTR("identifier \"org.mieweb.ozwell.connect-neb.cua-driver\""),
                                                  kSecCSDefaultFlags, &requirement);
    if (!rc) rc = SecStaticCodeCheckValidity(child, kSecCSStrictValidate | kSecCSCheckAllArchitectures, requirement);
    BOOL valid = NO;
    if (!rc) {
        NSString *owner = team(host), *signer = team(child);
        valid = owner ? [owner isEqualToString:signer] : !signer;
    }
    if (requirement) CFRelease(requirement);
    if (child) CFRelease(child);
    if (host) CFRelease(host);
    return valid;
}

static void endChild(NSTask *task) {
    if (!task.running) return;
    [task terminate];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (task.running) kill(task.processIdentifier, SIGKILL);
    });
}

@implementation OZDesktopHost {
    NSTask *_driver, *_probe;
    NSString *_folder;
    NSPipe *_liveness;
    NSUInteger _attempt;
}
@synthesize failure = _failure, verified = _verified, checking = _checking;

- (NSURL *)executable {
    return [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/cua-driver"];
}

- (NSString *)socketPath {
    return [_folder stringByAppendingPathComponent:@"desktop.sock"];
}

- (void)stop {
    ++_attempt;
    _checking = NO;
    _verified = NO;
    _failure = nil;
    endChild(_probe);
    _probe = nil;
    [_liveness.fileHandleForWriting closeFile];
    _liveness = nil;
    endChild(_driver);
    _driver = nil;
    if (_folder) [NSFileManager.defaultManager removeItemAtPath:_folder error:nil];
    _folder = nil;
}

- (void)fail:(NSString *)message {
    [self stop];
    _failure = message;
    if (self.changed) self.changed();
}

- (NSTask *)newChild:(NSURL *)binary arguments:(NSArray *)arguments {
    NSTask *task = [NSTask new];
    task.executableURL = binary;
    task.arguments = arguments;
    task.currentDirectoryURL = [NSURL fileURLWithPath:_folder];
    task.environment = OZChildEnvironment();
    task.standardInput = NSFileHandle.fileHandleWithNullDevice;
    task.standardOutput = NSFileHandle.fileHandleWithNullDevice;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    return task;
}

- (void)probeDriver {
    NSURL *node = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/node"];
    NSString *script = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"neb/verify-driver.cjs"];
    _probe = [self newChild:node arguments:@[script, self.socketPath, NSBundle.mainBundle.bundleIdentifier,
                                            @(getpid()).stringValue, @(_driver.processIdentifier).stringValue]];
    __weak OZDesktopHost *weakSelf = self;
    _probe.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            OZDesktopHost *self = weakSelf;
            if (!self) return;
            if (task != self->_probe) return;
            self->_probe = nil;
            if (task.terminationReason != NSTaskTerminationReasonExit || !self->_driver.running) {
                [self fail:NSLocalizedString(@"The local check stopped. Try again.", nil)];
                return;
            }
            switch (task.terminationStatus) {
                case 0: {
                    const NSUInteger attempt = self->_attempt;
                    OZCheckLocalScreen(^BOOL{
                        return self->_attempt == attempt && self->_driver.running;
                    }, ^(BOOL success) {
                        if (attempt != self->_attempt) return;
                        if (!success || !self->_driver.running) {
                            [self fail:NSLocalizedString(@"Screen check failed. Unlock this Mac and review the capture request.", nil)];
                            return;
                        }
                        self->_checking = NO;
                        self->_verified = YES;
                        if (self.changed) self.changed();
                    });
                    break;
                }
                case 2: [self fail:NSLocalizedString(@"Could not confirm Ozwell Connect owns this helper. Reopen the installed app.", nil)]; break;
                case 3: [self fail:NSLocalizedString(@"Recheck both permissions in Settings, then quit and reopen Ozwell Connect.", nil)]; break;
                default: [self fail:NSLocalizedString(@"Could not check the local helper. Try again or skip Desktop.", nil)];
            }
        });
    };
    if (![_probe launchAndReturnError:nil]) [self fail:NSLocalizedString(@"Could not start the screen check. Reinstall Ozwell Connect.", nil)];
}

- (void)waitForSocket:(NSTask *)task until:(NSDate *)deadline {
    if (_driver != task) return;
    struct stat info;
    if (task.running && lstat(self.socketPath.fileSystemRepresentation, &info) == 0 &&
        S_ISSOCK(info.st_mode) && info.st_uid == geteuid()) {
        [self probeDriver];
        return;
    }
    if (!task.running || deadline.timeIntervalSinceNow <= 0) {
        [self fail:NSLocalizedString(@"The desktop helper did not start. Try again or skip Desktop.", nil)];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        [self waitForSocket:task until:deadline];
    });
}

- (void)launchDriver {
    NSString *bundle = NSBundle.mainBundle.bundleIdentifier;
    _folder = OZPrivateDirectory();
    if (!_folder || !bundle.length) {
        [self fail:NSLocalizedString(@"Could not prepare a private screen check.", nil)];
        return;
    }
    // Launch directly under the signed AppKit process so macOS attributes
    // both privacy permissions to the app the owner chose.
    _driver = [self newChild:self.executable arguments:@[@"serve", @"--embedded", @"--host-bundle-id", bundle,
        @"--socket", self.socketPath, @"--pid-file", [_folder stringByAppendingPathComponent:@"desktop.pid"],
        @"--permission-mode", @"standard"]];
    NSMutableDictionary *env = OZChildEnvironment();
    // No inherited standalone history preferences, analytics or update requests.
    env[@"DO_NOT_TRACK"] = @"1";
    env[@"CUA_DRIVER_RS_UPDATE_CHECK"] = @"0";
    env[@"CUA_DRIVER_RS_HOME"] = _folder;
    env[@"CUA_DRIVER_HOME"] = _folder;
    env[@"CUA_DRIVER_EMBEDDED"] = @"1";
    env[@"CUA_DRIVER_HOST_BUNDLE_ID"] = bundle;
    env[@"CUA_DRIVER_PARENT_LIVENESS_STDIN"] = @"1";
    _driver.environment = env;
    _liveness = [NSPipe pipe];
    _driver.standardInput = _liveness;
    __weak OZDesktopHost *weakSelf = self;
    _driver.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            OZDesktopHost *self = weakSelf;
            if (!self) return;
            if (self->_driver == task) [self fail:NSLocalizedString(@"The private helper stopped. Check access again to resume.", nil)];
        });
    };
    if (![_driver launchAndReturnError:nil]) {
        [self fail:NSLocalizedString(@"Could not launch the private desktop helper. Reinstall Ozwell Connect.", nil)];
        return;
    }
    [self waitForSocket:_driver until:[NSDate dateWithTimeIntervalSinceNow:15]];
}

- (void)checkScreen {
    if (_checking || _verified) return;
    [self stop];
    _checking = YES;
    const NSUInteger attempt = _attempt;
    if (self.changed) self.changed();
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        BOOL valid = verifiedHelper(self.executable);
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self->_attempt != attempt) return;
            if (valid) [self launchDriver];
            else [self fail:NSLocalizedString(@"The installed helper did not pass signature verification. Download a fresh copy.", nil)];
        });
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 90 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self->_attempt == attempt && self->_checking)
            [self fail:NSLocalizedString(@"The check timed out. Review any open macOS requests and try again.", nil)];
    });
}
@end
