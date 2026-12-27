# Ozwell Control for macOS

Ozwell Control is the universal AppKit launcher for macOS 14 and newer. The
[owner walkthrough](../../../../docs/ozwell-control-macos.md) covers installation,
permissions and starting or stopping a session. Terminal installations continue
to use the separately installed CuaDriver app.

## Permission ownership

* `main.m` reads the invitation or saved registration, shows the destination,
  and asks for permissions only when the owner selects Desktop and opens the
  corresponding settings. Fresh installs start with all sharing options off.
* `Guide.m` draws simulated gestures in a movable panel. Its animations
  never take a screenshot, send mouse events or grant access. The permission
  indicators come from the host's macOS checks.
* `DesktopHost.m` starts the private embedded driver directly under the signed
  app after the owner chooses **Check screen**. `verify-driver.cjs` verifies
  the actual parent, bundle, driver process and grants through the private
  socket. `ScreenCheck.m` then checks a single 16 × 16 frame in memory with
  ScreenCaptureKit. The callback returns only a success flag.
* The foreground Neb process starts only after the owner connects. Desktop
  sharing requires a successful check. A permission loss or helper exit stops
  the session. The owner must explicitly start it again.

The signed app carries its own runtime, native dependencies, driver and notices.
The disk image also contains a shortcut to Applications and a fixed-size
`.ozwell-pairing` slot. The invitation stays outside the signature. An installed
copy can use the owner's existing device identity or ask the owner to select
the mounted disk for first pairing.

## Build and notarize

Run from the repository root on a Mac with Python 3.12+, Xcode and Node.js 24.
The builder checks pinned hashes for the CLI, package lock, universal Node
installer and Cua release. It verifies the upstream signature before signing
the embedded executable under the app's team. Keep the SDK, executable and
notices in sync when changing versions. To refresh the Finder layout, use
`finder_layout.py` with the dependency listed in that file.

```sh
(cd packages/neb && npm ci --workspaces=false && npm run pack:neb)
python3 packages/neb/installers/macos/build.py --verify-inputs
python3 packages/neb/installers/macos/build.py --build-app 'Ozwell Control.app' \
  --identity "$MAC_SIGNING_IDENTITY"
ditto -c -k --sequesterRsrc --keepParent 'Ozwell Control.app' 'Ozwell Control.zip'
xcrun notarytool submit 'Ozwell Control.zip' --keychain-profile "$MAC_NOTARY_PROFILE" --wait
xcrun stapler staple 'Ozwell Control.app'
xcrun stapler validate 'Ozwell Control.app'
spctl --assess --type execute --verbose=2 'Ozwell Control.app'
python3 packages/neb/installers/macos/build.py --pack-app 'Ozwell Control.app' --output artifacts/standalone
```

For Xcode Developer ID distribution, use **Export Notarized App** after
acceptance and pass the exported, stapled copy to `--pack-app`. Omit
`--identity` only for local development. Ad hoc signatures cannot reproduce
the release identity or the hardened Node library validation policy.

Publish `neb-macos.dmg` and `neb-macos-layout.json` together in the
Orchestrator artifact directory. The layout includes the exact image hash
and the app name. The dashboard uses that name to show matching setup steps.
Images without an app name retain the original Connect Neb instructions.
Orchestrator streams the compressed image, fills only the invitation slot and
updates the three UDIF checksums. A raw template has no valid invitation.

## Verify the build

The first two tests exercise the native interface and the real SDK with
synthetic permission and socket inputs. They require no capture or input
grants. The third uses a temporary identity and a loopback Orchestrator to
personalize, verify and mount a release, enroll with zero resources and
confirm disconnection. Supply the signed app path instead of the release
directory to test the bundled CLI before packaging.

```sh
packages/neb/installers/macos/test/run-native.sh
node --test packages/neb/installers/macos/test/verify-driver.test.cjs
node --experimental-transform-types packages/orchestrator/test/manual/mac-pairing.mjs artifacts/standalone
```

Add `--gui` to the pairing test on an unlocked Mac whose test runner already
has Accessibility access. It checks the mounted installation guide without
consuming the invitation, then reconnects a temporary installed copy after
ejecting the disk, then checks **Stop sharing** and **Cancel**. It never
requests desktop grants or uses your actual identity.

For a manual release check, download from **Add device** on a clean Mac,
confirm Gatekeeper accepts the app and verify that both Settings panes list
**Ozwell Control**. Test denial, grant, quit and reopen, local verification,
relay viewing and input, revocation and stopping. Confirm that a relaunch
never shares anything until the owner chooses to connect again.
