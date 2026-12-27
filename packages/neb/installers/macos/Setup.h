#import "Guide.h"

// These states describe what remains for the owner to do. Animations and
// elapsed time are deliberately absent from the authorization decision.
static inline OZGuideStep OZSetupStep(BOOL desktop, BOOL screen, BOOL input, BOOL checking, BOOL verified, BOOL failed) {
    if (!desktop) return OZChoose;
    if (!screen) return OZScreen;
    if (!input) return OZInput;
    if (checking) return OZChecking;
    if (failed) return OZFailed;
    return verified ? OZReady : OZVerify;
}
