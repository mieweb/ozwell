# Ozwell Control for macOS

**Ozwell Control** includes a private copy of Cua Driver. Look for **Ozwell Control** in both macOS permission lists. If you used the separate CuaDriver app before, you’ll need to approve Ozwell Control the first time you share your desktop.

Download and open the [animated setup preview](ozwell-control-preview.html) locally in a browser. Select a chapter or use the arrow keys to jump to a gesture. This preview uses simulated examples. The installed guide reads the actual permission state. For installation steps, see [Mac setup](neb.md#macos).

![The setup guide shows Screen Recording granted and highlights the Accessibility switch the owner still needs to turn on.](ozwell-control-permissions.jpg)

## What the owner sees

1. **Install Ozwell Control.** Drag the app from the downloaded disk image into Applications, then open the installed copy. Keep the image mounted until pairing finishes. On first launch, select the invitation disk when prompted and confirm the displayed Orchestrator address. A previously paired Mac can reuse its saved identity.
2. **Choose Desktop.** Checking this box opens a guide immediately, before any system prompt. Leave Desktop unchecked to skip both permissions. Shell and Files remain independent choices.
3. **Review both permissions.** The guide shows which permissions are granted and which are still needed. Choose **Open Settings** for the first missing permission. The guide skips steps you’ve already completed.

   | Permission in Privacy & Security | Why Ozwell Control needs it |
   | --- | --- |
   | [Screen & System Audio Recording](https://support.apple.com/guide/mac-help/mchld6aa7d23/mac) | Lets the remote viewer see your screen, including visible notifications. Choose the screen recording list. Audio-only access cannot share your screen. |
   | [Accessibility](https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/mac) | Allows remote clicks, scrolling and typing in your apps. |

4. **Turn on Ozwell Control** in each pane, starting with screen recording. If the app is missing, click **+**, select Ozwell Control in Applications and click **Open**. Authenticate in macOS if asked. Follow any **Quit & Reopen** prompt. Resume at the first unfinished step.
5. **Verify locally.** Choose **Check screen** to capture one frame on this Mac. Ozwell Control discards the frame without sending or saving it. Approve any additional capture request from macOS. When the guide says **Ready to share**, click **Done**. Sharing is still off.
6. Choose **Start sharing** in the main window. In the Orchestrator dashboard, click **Open desktop**. The viewer starts in view-only mode. Choose **Enable control** to send clicks and keystrokes. Use **Stop sharing** on the Mac to disconnect until you choose to start again. You can revoke either permission in System Settings.

If the three-minute invitation expires during setup, use **Add device** to download a fresh disk image. Open it, then click **Choose invitation disk…** in the installed app. You can keep the permissions you’ve already granted.

## Guide behavior

Move the guide beside System Settings or close it and reopen it with **Setup guide**. Each illustration demonstrates a gesture without reading your screen, moving your pointer or changing a switch. You can pause or replay an example with the buttons. Command-R replays the example in the guide. VoiceOver announces step changes. With Reduce Motion enabled, examples start as stills.

While Desktop is selected, Ozwell Control checks macOS permissions every second and when the app becomes active. The checklist reflects those checks. Finishing an animation cannot mark a permission as granted. If a check fails, try again or choose **Skip Desktop**. If either permission is lost while sharing the desktop, Ozwell Control stops the session.

## Packaging and release checks

Keep the one-time invitation outside the signed app. Copying the app leaves the invitation on the disk image. Validate the selected disk’s invitation, handle expiry with a fresh download and avoid logging the token.

Ozwell Control uses [Cua Driver’s embedded mode](https://github.com/trycua/cua/blob/cua-driver-rs-v0.38.0/libs/cua-driver/rust/Skills/cua-driver/EMBEDDING.md). The [Mac launcher](../packages/neb/installers/macos/main.m) runs the [private helper](../packages/neb/installers/macos/DesktopHost.m) as a direct child of the signed AppKit host. The host requests both grants. After approval, **Check screen** starts the helper on a private socket and verifies its parent process and permission attribution. A mismatch blocks desktop sharing. Neb connects to that socket only after the owner starts sharing. A permission change requires a new check. The [build](../packages/neb/installers/macos/build.py) pins the upstream release, verifies the vendor signature and preserves the [MIT](https://github.com/trycua/cua/blob/cua-driver-rs-v0.38.0/LICENSE.md) and dependency notices. Sign nested code first, then sign and notarize the app under a stable MIE identity.

Test fresh installs, migration from standalone CuaDriver with new approvals, updates, missing rows, denial, relaunch and revocation. Confirm both panes name Ozwell Control. Verify an external viewer can only connect after **Start sharing**, and loses access on **Stop sharing**.
