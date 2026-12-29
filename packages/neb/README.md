# Nebuchadnezzar

Neb shares the desktop, shell and files selected by the computer's owner and connects outbound to Ozwell Orchestrator. It runs as the current OS user. A desktop lease coordinates the registered device channel with local HTTP and MCP access. OS session locks block desktop calls while independently shared shell and file tools stay available.

Use **Add device** on your Orchestrator to obtain a one-time pairing URL. With Node.js 24 or newer installed, run:

```sh
npx ozwell neb "https://orchestrator.example.com/pair/<key>"
```

With **Desktop** shared and the computer unlocked, choose **Open desktop** in the signed-in Orchestrator dashboard. The browser connects to Orchestrator over HTTPS and Neb connects outbound over WSS. Keep Neb's local port private. For a local viewer, run `npx ozwell neb --local-only --open`. Input starts off in both viewers. Choose **Enable control** to send mouse and keyboard events and press Escape to stop.

Click or tap a remote field, then open **Keyboard** for touch typing and remote Cut, Copy and Paste. Paste plain text from your device into the keyboard field. Review text containing tabs or line breaks before sending. Pinch to zoom and swipe to pan, or use the zoom buttons and hand tool. Click the percentage to fit the desktop again.

For Windows, macOS and Linux owner setup, see the [Neb guide](https://github.com/mieweb/ozwell/blob/main/docs/neb.md). Build and test this package from `packages/neb` with `npm ci --workspaces=false`, `npm run build` and `npm test`. The scoped package version is released independently of the public CLI. The [Windows and Linux installer guide](installers/standalone/README.md) and [macOS installer guide](installers/macos/README.md) describe the bundled downloads.
