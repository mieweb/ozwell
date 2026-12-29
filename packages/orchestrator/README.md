# Ozwell Orchestrator

Ozwell Orchestrator is a standalone control plane for agents using Neb on actual
devices and `ozwell-computer` virtual Linux/X11 desktops. Device connections and
managed-computer provisioning are independent; a local device installation can
run without a provisioning provider.

The `@mieweb/ozwell-orchestrator` package provides the `ozwell-orchestrator`
server and admin commands. On Linux with systemd and Node.js 24+, `setup`
installs and starts the device service behind your HTTPS proxy.

The public home page explains Orchestrator and offers a login button. Signed-in
users can see their devices and generate a one-time pairing key. Register
Orchestrator as a web client with Authentik or another OpenID Connect provider
and use `https://<your-orchestrator-host>/auth/callback` as the redirect URI.
Orchestrator handles the login behind your HTTPS reverse proxy. The guide covers
client settings, session lifetime and how to keep existing device ownership
when moving from oauth2-proxy. [Configure browser sign-in](../../docs/orchestrator.md#browser-sign-in-with-openid-connect)

Click **Add device** to generate a three-minute pairing link. On the computer
you want to share, double-click the Windows `.exe`, install
[Ozwell Control for macOS](../../docs/ozwell-control-macos.md), or run the
Linux `.sh` with `sh`. If your Mac download contains **Connect Neb**, run it
directly from the disk image. The downloads include their runtime.

With Node.js 24+ and npm, you can also use the
[terminal commands your server offers](../../docs/orchestrator.md#enroll-and-connect-a-device).
Servers with the Neb archive offer curl and npx. Servers configured for npm
pairing can offer npx even without the archive.

Choose what to share, keep Neb running, and click **OK** to see your device.
[Neb quickstart](../../docs/neb.md#add-a-device)

Once the package is published to npm, use your public hostname in this command.

```bash
sudo npx --yes @mieweb/ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

Before publication, download the `ozwell-orchestrator-npm` artifact from a
successful **Test** run for a trusted commit or pack both components locally.
[Linux installation and verification](../../docs/orchestrator.md#install-the-linux-system-service)

- [Orchestrator guide](../../docs/orchestrator.md): architecture, standalone setup,
  device enrollment, mixed-device/VM workflows, MCP tools, providers and operations.
- [Neb guide](../../docs/neb.md): install and configure the actual-device agent on
  macOS, Windows or Linux and choose which assets to share.
- [Implementation plan](plan.md): device-specific WebAuthn approval, MCP OAuth, cluster and
  coordination work, plus current verification gates.

Run examples from the working directory stated in the guide. The current device
pilot uses trusted operator credentials; the guide distinguishes it from the
planned authorization model.

## Provisioning and controlling a desktop

Run the service with `ORCHESTRATOR_TOKEN` and a fixed `ORCHESTRATOR_PUBLIC_URL`. Sign in and use **Add device** to enroll a personal machine. To provision virtual desktops, install the appliance provider package next to Orchestrator and set `PROVIDER_URI`. A local plugin entry can be selected with `ORCHESTRATOR_PROVIDER_MODULE=/absolute/path/index.js`. The provider exports a map of URI schemes named `providerFactories` and a `catalog` of MCP tools. Each create receives an owner, an instance ID, and a short-lived enrollment bound to that allocation. A managed device's name can be changed without changing this association.

1. Call `create_computer` for an X11 VM, or use an already-paired machine.
2. Use `list_devices` to find either target. A paired VM includes its provider's `instance_id`.
3. Call `acquire_device`, pass its lease ID and fence to `device_call`, and call `release_device` when done. The VM's instance-scoped tool aliases route through the same device connector.
4. Use `start_computer` or `destroy_computer` for VM lifecycle. A provider with a stop operation also advertises `stop_computer`. User-owned devices stay under their owner's local control.

`ozwell-orchestrator admin` provides the existing operator CLI. Set `ORCHESTRATOR_DEVICE_MODE=false` for an existing provider-only deployment. Development and package testing can point `ORCHESTRATOR_NEB_PACKAGE_PATH` at a matching packed Neb tarball.

The public CLI, `@mieweb/neb`, and `@mieweb/ozwell-orchestrator` ship independently from mieweb/ozwell. The installer manifest pins the repository, tag, lengths and checksums of its downloads. The existing signed v0.1.5 installer release remains at its original repository until the first replacement release.
