#!/bin/sh
# Run from a logged-in macOS session, with no screen or input permissions.
# Set OZ_TEST_RENDER_DIR to an existing folder to keep the simulated UI images.
set -eu
cd "$(dirname "$0")/.."
unset SDKROOT
tmp=${TMPDIR:-/tmp}
work=$(mktemp -d "${tmp%/}/ozwell-native.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/home"
xcrun clang -fobjc-arc -Wall -Wextra -Werror -mmacosx-version-min=14.0 \
    -fsyntax-only main.m Guide.m DesktopHost.m ScreenCheck.m
xcrun clang -fobjc-arc -Wall -Wextra -Werror -mmacosx-version-min=14.0 \
    -framework AppKit -framework ApplicationServices test/setup.m Guide.m -o "$work/setup"
/usr/bin/sips -s format png -z 512 512 AppIcon.svg --out "$work/app.png" >/dev/null
/usr/bin/env -i HOME="$work/home" TMPDIR="$work/" PATH=/usr/bin:/bin \
    NEB_SHARING_FILE="$work/home/sharing.json" NEB_CONNECTOR_STATE_FILE="$work/home/device.json" \
    "$work/setup" "$work/home" "$work/app.png" "${OZ_TEST_RENDER_DIR:-}"
