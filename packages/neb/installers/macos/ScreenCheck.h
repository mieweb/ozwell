#import <Foundation/Foundation.h>

// Called by AppKit for an explicit owner request. Both callbacks run on the main queue.
void OZCheckLocalScreen(BOOL (^stillRequested)(void), void (^completion)(BOOL success));
