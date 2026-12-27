#import "ScreenCheck.h"
#import <CoreGraphics/CoreGraphics.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

void OZCheckLocalScreen(BOOL (^stillRequested)(void), void (^completion)(BOOL success)) {
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *content, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                // The owner may have canceled while macOS enumerated displays.
                if (!stillRequested()) return;
                SCDisplay *display = nil;
                CGDirectDisplayID primary = CGMainDisplayID();
                for (SCDisplay *candidate in content.displays) {
                    if (candidate.displayID == primary) { display = candidate; break; }
                }
                if (error || !display) { completion(NO); return; }

                // Like Cua's capture_probe_frame, exercise direct capture once. Only
                // the boolean result leaves the image callback. No file or cache.
                SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
                SCStreamConfiguration *config = [SCStreamConfiguration new];
                config.width = 16;
                config.height = 16;
                config.showsCursor = NO;
                config.capturesAudio = NO;
                [SCScreenshotManager captureImageWithFilter:filter configuration:config
                    completionHandler:^(CGImageRef image, NSError *captureError) {
                        BOOL ok = !captureError && image && CGImageGetWidth(image) && CGImageGetHeight(image);
                        dispatch_async(dispatch_get_main_queue(), ^{
                            if (stillRequested()) completion(ok);
                        });
                    }];
            });
        }];
}
