# Ozwell Orchestrator

Ozwell Orchestrator is a standalone server that routes authenticated clients to
registered devices and, optionally, provisions virtual computers. It can run by
itself with SQLite; Docker, opensource-server and an external database service
are not prerequisites for the registered-device pilot.

This is the canonical setup and operations guide for implemented behavior. The
[implementation plan](../packages/orchestrator/plan.md) contains the future identity,
approval, resource coordination and cluster contract and its remaining gates.
Platform installation and local owner setup belong in the [Neb guide](neb.md).

## Three components, two execution paths

| Component | Role | Default listener and entry point |
|---|---|---|
| **Orchestrator** | Authenticated discovery, enrollment, routing and optional virtual-computer provisioning | Port `8080`, `ozwell-orchestrator` |
| **Nebuchadnezzar** | Executes on an actual Mac, Windows or Linux device under its OS account and local sharing policy | `2069`, `neb` / `nebuchadnezzar`, or `dist/neb/cli.js` |
| **ozwell-computer** | Runs a virtual Linux/X11 desktop in a container or VM | `8080`, `ozwell-computer` or `dist/cli.js` |

The appliance embeds the separately released Neb control runtime. Each desktop has one connector and one local lease broker. The public ozwell CLI dispatches to the pinned Neb package.
Neb uses `NEB_*` settings; virtual computers retain `OZWELL_COMPUTER_*`,
`ozwell-computer.service` and the existing container identity. The Orchestrator
runs independently of either execution runtime.

```mermaid
flowchart LR
    clients["People and MCP agents"]
    subgraph actual["Actual devices"]
        mac["Neb on macOS"]
        win["Neb on Windows"]
        linux["Neb on Linux"]
    end
    subgraph server["Orchestrator deployment"]
        edge["nginx · orchestrator.example.com:443"]
        orch["Orchestrator · internal HTTP port 8080"]
        registry[("Device registry")]
        edge -->|"HTTP + WebSocket upgrade"| orch
        orch --- registry
    end
    clients -->|"HTTPS /mcp"| edge
    mac -->|"Outbound WSS"| edge
    win -->|"Outbound WSS"| edge
    linux -->|"Outbound WSS"| edge
    orch -->|"Optional VM lifecycle"| provider["Docker or opensource-server API"]
    provider --> vm["ozwell-computer · separate VM or container · 8080"]
    vm -->|"Embedded Neb · outbound WSS"| edge
```

Every Neb must be able to reach the proxy hostname over the internet, a LAN or a
VPN. Neb enrolls over HTTPS, then opens an authenticated WebSocket through the
same proxy. Orchestrator sends tool calls and receives results over that existing
connection. A device can stay behind NAT with its local port 2069 closed to
inbound traffic. New provider allocations receive a one-time enrollment tied to their owner and instance ID. The appliance connects back, and its device appears beside physical machines. Legacy, unenrolled instances still use the provider endpoint until migrated.

The device registry stores device identities and ownership (SQLite by default).
Other databases could serve the same role once their storage adapters are implemented.

## Runnable reverse-channel pilot

The current pilot provides a durable SQLite registry, single-use enrollment,
Ed25519-authenticated outbound WebSockets, owner-scoped inventory, session and
sharing status, and a desktop lease enforced by each connector. Set
`ORCHESTRATOR_DEVICE_MODE=true`; omit `PROVIDER_URI` to run without provisioning.
Install the appliance provider plugin and set PROVIDER_URI to expose registered-device and managed-computer tools together. ORCHESTRATOR_PROVIDER_MODULE may be an installed package or an absolute path to its entry point. Device mode is the default. Set ORCHESTRATOR_DEVICE_MODE=false to run the original provider-only service.

The device dashboard can authenticate people through OpenID Connect (OIDC).
Management and MCP clients use an operator-managed bearer token plus trusted
`X-Ozwell-User-Id` and `X-Ozwell-Agent-Name` headers. Anyone holding that token can
assert those labels. They are not independently authenticated user or agent
principals. Give the token only to a trusted operator or gateway, which must
control the labels.

Local passkey login, device-specific WebAuthn approval, MCP OAuth,
delegated grants, PostgreSQL/replica routing, host-wide arbitration and instrument
adapters remain in the [plan](../packages/orchestrator/plan.md). Their proposed routes and
configuration are not enabled by the commands below.

### Start the standalone Orchestrator

#### Install the Linux system service

Use a Linux host with systemd, npm, `flock` (util-linux) and a system-wide
Node.js 24 or newer under `/usr` or `/opt`. Setup installs runtime dependencies
from the npm registry, including when you supply a tarball. Choose the
HTTPS hostname your devices will use. Once `@mieweb/ozwell-orchestrator` has
its first public npm release, run this command on the server.

```bash
sudo npx --yes @mieweb/ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

To keep the operator CLI on your PATH, install the published package globally and run setup.

```bash
sudo npm install -g @mieweb/ozwell-orchestrator
sudo ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

**Before the first npm release**, choose a trusted commit and open its successful
**Test** run in GitHub Actions. Download the `ozwell-orchestrator-npm` artifact
and extract `ozwell-orchestrator.tgz` from the ZIP. The Linux job checks that
the package contains the same Neb archive used in its pairing test.

To build locally, start in the root of a clean checkout. Pack Neb first so
Orchestrator can include it at `downloads/neb.tgz`.

```bash
set -e
npm ci
npm ci --prefix packages/orchestrator --workspaces=false
pack_dir="$(mktemp -d)"
npm pack --workspace @mieweb/neb --pack-destination "$pack_dir"
mkdir -p packages/orchestrator/downloads
mv "$pack_dir"/mieweb-neb-*.tgz packages/orchestrator/downloads/neb.tgz
npm pack ./packages/orchestrator --pack-destination "$pack_dir"
mv "$pack_dir"/mieweb-ozwell-orchestrator-*.tgz "$pack_dir/ozwell-orchestrator.tgz"
echo "$pack_dir/ozwell-orchestrator.tgz"
```

Copy `ozwell-orchestrator.tgz` to the Linux server and pass its absolute path to
`npx`. This example assumes the file is at `/tmp/ozwell-orchestrator.tgz`.

```bash
sudo npx --yes --package=/tmp/ozwell-orchestrator.tgz ozwell-orchestrator setup \
  --public-url https://orchestrator.example.com
```

Setup installs the runtime under `/opt/ozwell-orchestrator`, generates the
management credential and starts `ozwell-computer-orchestrator.service` in
device mode. The service reads its root-only configuration from
`/etc/default/ozwell-computer-orchestrator` and stores its registry in
`/var/lib/ozwell-orchestrator/orchestrator.sqlite`. It continues running after
you log out or clear the npm cache.

To upgrade, rerun setup with the new package and the same public origin. Setup
preserves the existing environment file and device registry. An existing
manually installed unit with the same name must be managed separately.

```bash
systemctl is-active ozwell-computer-orchestrator
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/health
```

Expect `active` and HTTP `204`, respectively. Use
`journalctl -u ozwell-computer-orchestrator` to inspect startup logs.

The setup listener binds to `0.0.0.0:8080` so a reverse proxy outside the guest
can reach it. Configure the proxy upstream as `http://<guest-private-IP>:8080`
and limit access to this port to the proxy and local operators. For a proxy on
the same machine, set `ORCHESTRATOR_HOST=127.0.0.1` in the service environment
file and restart the unit. The public origin stays the same in either topology.

#### Run from a checkout

For a foreground development run, start in the repository root. The first
two commands build Neb for testing on the same machine.

```bash
npm ci
npm run build --workspace @mieweb/neb
cd packages/orchestrator
npm ci
node -e "require('node:fs').writeFileSync('/tmp/ozwell-orchestrator-token', require('node:crypto').randomBytes(32).toString('base64url'), {mode:0o600})"
ORCHESTRATOR_TOKEN="$(cat /tmp/ozwell-orchestrator-token)" \
  ORCHESTRATOR_DEVICE_MODE=true npm start
```

These are POSIX shell examples; platform-specific device startup commands are in
[neb.md](neb.md). Keep the token file private. `npm start` loads
`packages/orchestrator/.env` when present; environment variables take precedence. Ensure
an existing `.env` has no `PROVIDER_URI` if this run should disable provisioning.
The foreground listener defaults to `127.0.0.1:8080`. Device mode requires authentication.
For a same-host debug run with ozwell-computer already on 8080, add
`ORCHESTRATOR_PORT=8090` to the start command. For direct loopback access, use
`http://127.0.0.1:8090` for Neb's `--orchestrator`, the admin CLI's `--url`
and the MCP client's origin.

SQLite defaults to `orchestrator.sqlite` in the platform's user-data directory:

| Platform | Default directory |
|---|---|
| macOS | `~/Library/Application Support/ozwell-orchestrator` |
| Linux | `$XDG_DATA_HOME/ozwell-orchestrator`, otherwise `~/.local/share/ozwell-orchestrator` |
| Windows | `%LOCALAPPDATA%\ozwell-orchestrator` |
| Linux system service or Orchestrator container | `/var/lib/ozwell-orchestrator` |

Set `ORCHESTRATOR_DATA_DIR` to an absolute directory, or select a file with
`DATABASE_URL=sqlite:///absolute/path/registry.sqlite`. Unsupported database URLs
and `DEPLOYMENT_MODE=cluster` fail startup; the implemented profile is `local`.
Use one process/replica for device mode. Independent SQLite files and a shared
network-mounted WAL file do not provide cluster coordination.

For remote devices, set `ORCHESTRATOR_PUBLIC_URL=https://orchestrator.example.com`
in the server environment before starting Orchestrator. The systemd setup command
records this value for you. Configure nginx to terminate TLS on 443 and forward
requests to the Orchestrator listener on port 8080. Forward WebSocket
upgrades at `/device/v1/connect` and allow streaming MCP responses at `/mcp`.
Neb's `--orchestrator` must match that HTTPS origin. For local debugging, HTTP
is supported on loopback. Machine enrollment and connector routes authenticate
with their own credentials and must be reachable without a browser-login redirect.
If the hosting platform applies browser sign-in to an entire HTTP service, use
a dedicated device endpoint for `POST /device/v1/enroll` and the WebSocket
upgrade at `GET /device/v1/connect`. Set the public origin to that endpoint's
hostname, and keep management and MCP traffic on the trusted operator route.
Where the proxy also forwards `GET /health`, request
`https://orchestrator.example.com/health` from a device's network to verify DNS,
TLS and proxy routing.

When upgrading an existing proxied server from 8090, point nginx at the new
upstream port and keep the external HTTPS origin. Enrolled devices continue to
use that origin. If devices were enrolled directly against
`http://127.0.0.1:8090`, keep the old port explicitly or enroll them with fresh
connector state at the new origin.

### Browser sign-in with OpenID Connect

In device mode, Orchestrator signs a person into the dashboard at `/`. The same
session protects `/downloads/neb.tgz` when the archive is present. The identity provider authenticates
the person and applies its access and MFA policies. Orchestrator verifies the
result and lists devices for that owner. Management and MCP clients continue to
use the operator credential. Neb uses its enrollment credential and device key.

1. Register a web application with your OIDC provider. Enable the authorization
   code flow with PKCE (S256), signed ID tokens, the `openid` scope and optionally
   `profile`. Register one exact redirect URI, such as
   `https://orchestrator.example.com/auth/callback`. Assign access to the people
   who should be able to sign in.
2. Copy the exact HTTPS `issuer` from the provider's OpenID configuration,
   including any trailing slash. Orchestrator discovers the provider's endpoints
   and public signing keys using that issuer. The server needs outbound HTTPS
   access to discovery, token and signing-key endpoints.
3. Set the public HTTPS origin, issuer and client credentials on the device
   service. For the systemd installation, edit the root-only
   `/etc/default/ozwell-computer-orchestrator`.

```sh
ORCHESTRATOR_PUBLIC_URL=https://orchestrator.example.com
ORCHESTRATOR_OIDC_ISSUER=https://identity.example.com/application/o/ozwell/
ORCHESTRATOR_OIDC_CLIENT_ID=ozwell
ORCHESTRATOR_OIDC_CLIENT_SECRET=replace-with-the-registered-client-secret
ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=client_secret_basic
```

A confidential client defaults to `client_secret_basic`. Set
`ORCHESTRATOR_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=client_secret_post` if the client
registration requires credentials in the token request body. To supply the
secret from a file, use `ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE` in place of
`ORCHESTRATOR_OIDC_CLIENT_SECRET` and give the service account read access to
the file. For a registered public PKCE client, omit both secret settings and use
`none` (the default without a secret). The default ID token signing algorithm
is `RS256`. If the client registration uses another supported asymmetric
algorithm, set `ORCHESTRATOR_OIDC_ID_TOKEN_SIGNED_RESPONSE_ALG` to its exact
name, for example `ES256`.

**Authentik.** In the admin interface, open **Applications → Applications → New
Application** and choose an **OAuth2/OpenID Provider**. Select the per-provider
issuer mode, a strict redirect URI, an asymmetric signing key and the default
`openid` and `profile` scope mappings. Choose an authorization flow and bind the
intended users or groups. With application slug `ozwell`, the issuer has the
form shown above. [Authentik application setup](https://docs.goauthentik.io/add-secure-apps/applications/manage_apps)
and [OAuth2 provider settings](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/).

**Other providers.** Use the provider's registered client ID, client
authentication method and published issuer with the same callback. For example,
a Keycloak realm can publish `https://identity.example.com/realms/research`
as its issuer. [Keycloak OIDC endpoints](https://www.keycloak.org/securing-apps/oidc-layers).

Point the HTTPS reverse proxy at Orchestrator and forward the login and callback
paths. Configure proxy access logs to omit the query string on `/auth/callback`,
which carries a one-time authorization code. Native OIDC takes precedence when a legacy proxy cookie is also
configured. With native login configured, the proxy can forward the request
without a separate browser sign-in challenge.

For the systemd install, run `sudo systemctl restart ozwell-computer-orchestrator`,
then open `/` in a private window. The public page explains Orchestrator.
Choose **Log in** to start sign-in at `/auth/login`. After sign-in, the browser
returns through `/auth/callback` to the dashboard or the Neb download it
originally requested. Orchestrator gives the browser an opaque, HTTP-only session
cookie. The server keeps sessions in memory for up to eight hours or the ID
token's expiry, whichever comes first. Run one device-mode Orchestrator instance.
A restart ends browser sessions and pending sign-ins. **Sign out** ends the
local session. The provider manages its own single sign-on session.

#### Device ownership after sign-in

Orchestrator uses the verified issuer and subject (`iss` and `sub`) to look
up a persistent local owner ID. A new identity receives an owner ID on first
use. The dashboard issues each enrollment key for that owner.
Display names and email addresses can change independently of
device ownership.

To keep devices previously enrolled under a proxy or operator-assigned owner,
verify the exact existing owner ID and independently verify the subject issued
for this OIDC client. A provider can issue different subjects to different
clients for the same person. On the Orchestrator host, run the following as a
local account with write access to the existing registry. On Linux and macOS
the registry file must be private to its owner (mode `0600`).

```bash
ozwell-orchestrator device-admin link-oidc \
  --database /var/lib/ozwell-orchestrator/orchestrator.sqlite \
  --user '<existing owner ID>' \
  --issuer 'https://identity.example.com/application/o/ozwell/' \
  --subject '<verified subject for this client>'
```

Use the installed binary at
`/opt/ozwell-orchestrator/current/node_modules/.bin/ozwell-orchestrator` for
the systemd setup. Each owner can be linked to one OIDC identity. Link before
first sign-in when possible. A later link requires that the automatically
assigned owner has no devices or live enrollment credentials. After linking,
refresh the dashboard to verify the existing inventory.

### Browser sign-in behind oauth2-proxy

For an installation using the legacy browser integration, leave the
`ORCHESTRATOR_OIDC_*` settings unset, enable authentication on
the proxy route and set these values in the device service environment. For a
systemd installation, edit `/etc/default/ozwell-computer-orchestrator` and
restart `ozwell-computer-orchestrator`.

```sh
ORCHESTRATOR_PUBLIC_URL=https://orchestrator.example.com
ORCHESTRATOR_BROWSER_SESSION_COOKIE=__Host-oauth2_proxy
```

Use the session cookie name configured by your proxy. The HTTPS origin must
serve oauth2-proxy's `/oauth2/userinfo`. Orchestrator sends the session cookie
there to verify each page request. It uses the returned `user` field as the
device owner and `preferredUsername` as the display name. The dashboard verifies
the same session before generating a pairing key. Management and MCP clients use
the Orchestrator bearer credential.

A proxy that challenges every path will also challenge visitors to the public
page and redirect Neb's enrollment requests. Native OIDC allows the HTTPS proxy
to forward traffic while Orchestrator authenticates each protected route.

### Relay a desktop through the firewall

The signed-in device owner can choose **Open desktop** on the dashboard when an online Neb advertises a shared desktop and viewer support. Both Neb and Orchestrator need compatible builds. Pairing an older device still works. Its dashboard entry omits the link until Neb is updated.

```text
Owner's browser ── HTTPS ──► Orchestrator ◄── outbound WSS ── Neb on the device
                      frames and input travel in both directions
```

1. Configure `ORCHESTRATOR_PUBLIC_URL` with the public HTTPS origin and enable browser sign-in. Allow the browser and the device to reach this origin, typically on TCP 443. Leave Neb bound to loopback. No inbound device port or port forwarding is needed.
2. Forward `POST /device/v1/enroll` and the WebSocket upgrade for `/device/v1/connect` to Orchestrator. Allow long-lived WebSockets and the 15-second heartbeat. Neb authenticates this connection with its enrolled key. Exempt these device paths from interactive login redirects.
3. Serve the dashboard, `/desktop-assets/*`, `/devices/:id/desktop` and its `open`, `frame`, `input` and `release` POST routes on the same origin. Preserve the browser cookie and Origin header. Route the viewer and device connection to the same Orchestrator process. Disable caching and body logging at proxies for these routes.

Orchestrator checks the browser session and device ownership for every operation. The browser receives a temporary viewer handle. Orchestrator holds the desktop lease and relays only screenshot, pointer and keyboard operations through the authenticated device channel. The browser needs no local Neb token or operator key. TLS terminates at the relay, so use an Orchestrator you trust with screen contents and input.

One viewer reserves the desktop against other viewers, agents and direct desktop calls on that Neb daemon. The lease lasts 20 seconds and renews during use. Pausing or hiding the tab closes the viewer and requests release after any in-flight operation finishes. If the browser disappears, Neb expires the lease. Neb checks sharing and OS session availability on the device. See [viewer controls and limitations](neb.md#view-and-control-a-desktop).

### Standalone device downloads

Linux service setup retrieves the release-pinned device installers and verifies their sizes and SHA-256 digests before activation. It stores them under `/opt/ozwell-orchestrator/installers/<release-tag>/`. The remote device needs only the download for its own operating system and CPU.

The repository’s Orchestrator Docker image also stages these files at build time. For a foreground service or a custom container image, run `ozwell-orchestrator installers /path/to/installers` once and set `ORCHESTRATOR_NEB_INSTALLER_DIR` to the versioned directory the command prints. Mount that directory read-only for the service. Orchestrator offers the platform builds present there. The server adds the authenticated owner’s short-lived invitation while streaming each file. Platform templates contain no device credentials.

### Enroll and connect a device

1. Sign in and click **Add device**. The dashboard creates a single-use link for your account, valid for three minutes.
2. Download the launcher on the target device. Each download includes the runtime and dependencies for its platform.
   - **Windows** — Double-click the `.exe`.
   - **macOS** — Drag **Ozwell Control** to **Applications**, open the installed copy and select the mounted disk if asked. For older **Connect Neb** downloads, run the app from the disk image. See [Mac setup](neb.md#macos).
   - **Linux** — Run the downloaded `.sh` with `sh`.
3. Confirm the Orchestrator address, choose what to share and keep Neb running.
4. Click **OK** to return to your devices. The device shows **Online** once it has connected. To connect another device or replace an expired link, click **Add device** again.

Treat the setup link and its downloads as private. Anyone with an unused link can enroll one device to its owner. The link stays valid when you download a launcher. Neb redeems it when it registers the device. Configure reverse proxies and request logging to omit the full path for `/pair/*`.

If you have Node.js 24+ and npm, you can use any terminal commands offered on **Add device**.
The curl and bundled npx options require a Neb package archive. The Orchestrator
npm package includes it. For Docker or a source checkout, make the matching
Neb tarball readable by the service and set `ORCHESTRATOR_NEB_PACKAGE_PATH`
to its absolute path inside the container or host.

If your npm registry serves an `ozwell` release with positional pairing links, set
`ORCHESTRATOR_NEB_NPM_PAIRING_AVAILABLE=true` to show `npx ozwell neb "<pairing-url>"`.
This npx option works even without a local Neb archive.

#### Operator-issued enrollment files

Choose the admin command for your installation. For the Linux service, run
this shell function on the server. The CLI reads the management credential
directly from the root-only service environment.

```bash
device_admin() {
  sudo /opt/ozwell-orchestrator/current/node_modules/.bin/ozwell-orchestrator device-admin \
    --env-file /etc/default/ozwell-computer-orchestrator "$@"
}
```

For a foreground checkout, open a second terminal in `packages/orchestrator/` and use
the token file from the startup example.

```bash
device_admin() { node src/device-admin.ts --token-file /tmp/ozwell-orchestrator-token "$@"; }
```

Then issue a credential for the intended owner.

```bash
device_admin --user alice enroll --out /tmp/ozwell-device-enrollment
```

The credential is owner-bound, single-use and expires after five minutes by
default. The CLI creates a private file and atomically replaces the entry at
`--out`. It writes `--lease-file` the same way. An existing symlink is replaced
and its target stays unchanged. Use a directory only the operator can modify.
Securely transfer the enrollment file to the target device if it runs elsewhere.
Keep the management token with the operator. For a remote Orchestrator, add
`--url https://orchestrator.example.com` to administrative commands.

On the target, install Neb and its backend, then review local sharing using the
instructions in [neb.md](neb.md). Run the connector under the target OS account.

```bash
neb configure
neb --update-url off \
  --orchestrator https://orchestrator.example.com \
  --enrollment-token-file /tmp/ozwell-device-enrollment \
  --connector-state-file "$HOME/.config/nebuchadnezzar/device.json" \
  --device-name "My device session"
```

Use your proxy's hostname in the command above. When Neb and Orchestrator are
both on your development machine, use `--orchestrator http://127.0.0.1:8080`
with the default listener. Installed `neb` is equivalent to `node dist/neb/cli.js`.
Automatic backend selection uses macOS, Windows or Linux/X11. A Linux host attaches to an existing
`$DISPLAY`; Neb does not create an Xvfb desktop. For Windows shell quoting,
login-task setup and OS permissions, use the platform instructions in the Neb
guide rather than copying the POSIX command verbatim.

The local checklist exports desktop, shell and file APIs. Fresh defaults are all
checked; the owner can save a subset or `none`. First startup in an interactive
terminal opens that checklist if no policy exists, before driver or network
startup. All unattended starts, including local-only sessions, require a saved sharing policy. Configure it as the OS user who will run Neb. Existing saved choices are preserved. Configuration
changes take effect after restarting Neb. A policy that omits desktop avoids
native desktop-driver startup and session probing entirely.

These choices control exported API categories, not OS isolation. A shared shell
runs as the daemon's OS account and can access its files, processes or GUI
indirectly; the file API root does not sandbox that shell. Desktop use also needs
the OS permissions and an available, unlocked interactive session.

The connector state contains a private device key. Protect and persist it; after
enrollment, reconnect with the same state and omit the consumed enrollment-file
option. Each OS user/daemon needs its own connector identity, port and local state.
Use separate token-file parent directories or explicit EMP paths, too. Running a
daemon per login does not make every login simultaneously eligible for desktop
input. Locked/inactive/unknown desktop states fail closed; shell availability is
reported separately and can remain available under that OS account.

### Discover targets and coordinate agents

Run these commands in the shell where you defined `device_admin`. Replace
`<device_id>` with the ID returned by inventory:

```bash
device_admin --user alice list
device_admin --user alice status <device_id>
device_admin --user alice \
  --agent agent-one call <device_id> get_session
```

Inventory includes offline registrations, advertised tool names, OS session
state, shared assets and coordination status. Offline inventory is historical.
Check `desktop_available`, `shell_available` and `files_available` independently;
an authenticated connection alone does not mean the desktop is usable.

Acquire a lease before desktop calls, including screenshot, window discovery and
accessibility reads. Keep the same user and agent label for its lifetime:

```bash
device_admin --user alice \
  --agent agent-one acquire <device_id> --lease-file /tmp/ozwell-desktop-lease.json
device_admin --user alice \
  --agent agent-one call <device_id> list_windows --lease-file /tmp/ozwell-desktop-lease.json
device_admin --user alice \
  --agent agent-one renew <device_id> --lease-file /tmp/ozwell-desktop-lease.json
device_admin --user alice \
  --agent agent-one release <device_id> --lease-file /tmp/ozwell-desktop-lease.json
```

Use `--args-file <json-file>` for tool arguments. A competing caller is refused
while the desktop is reserved. The default lease is 60 seconds; `--ttl-ms` accepts
1,000 through 300,000 ms. Renew before expiry; stale lease IDs or fences cannot
admit new desktop work. Release does not cancel already admitted work, and is
refused while desktop work is in flight. Shell and file calls require their
locally enabled categories but do not require the desktop lease.

There is one desktop lease **per connector**, not one broker spanning all users
and daemons on a host. The matched appliance routes desktop actions through its embedded broker. Physical keyboard and mouse input remain under the local operator’s control. An instrument shared across login sessions, such
as a microscope, needs the future host-wide resource arbiter and an appropriate
adapter or interlock before these leases can be treated as instrument ownership.

### Use MCP: device and virtual-computer catalogs

Point a Streamable HTTP MCP client at `https://orchestrator.example.com/mcp`
through your proxy, or `http://127.0.0.1:8080/mcp` locally. Supply these headers.

```text
Authorization: Bearer <ORCHESTRATOR_TOKEN>
X-Ozwell-User-Id: alice
X-Ozwell-Agent-Name: agent-one
```

`X-Ozwell-User-Email` and `X-Ozwell-User-Name` are optional metadata. A missing or
wrong bearer token returns 401; a missing user ID returns 400. The Orchestrator
handles each MCP POST with a fresh server; clients do not need a persistent
Orchestrator MCP session.

| Path | Tools and target selection | Coordination boundary |
|---|---|---|
| Registered devices | `list_devices`, `device_status`, `acquire_device`, `renew_device`, `release_device`, `device_call` | One connector desktop lease; shell and file APIs are independent |
| Provisioned X11 virtual computers | Provider lifecycle tools return an `instance_id` and, after registration, a `device_id`. Stop is available when supported by the provider. | The embedded Neb runtime enforces the same lease on managed desktop calls, including instance-scoped aliases. |

For devices, discover each target's advertised tool names first. Inventory does
not contain per-device argument schemas: use the [MCP tool catalog](https://github.com/mieweb/ozwell-computer/blob/main/docs/mcp-tools.json)
and backend documentation for argument shapes. `device_call.arguments` is a
generic object. Call `device_call`
with `device_id`, the advertised tool `name`, and its `arguments`. Desktop calls
also carry `lease_id` and `fence`, obtained from `acquire_device`; renew and release
use those fields too. Tools and capabilities differ by OS backend, saved sharing
policy and session availability. The device catalog is not a promise that every
computer tool works on every native target. Administrative enrollment/revocation
use `device-admin.ts` or the management HTTP API, not additional public MCP tools.
The device's local API token is not forwarded to the client.

For new managed desktops, instance-scoped aliases accept the same `lease_id` and `fence` as `device_call`. Orchestrator resolves the instance ID against its owner-bound allocation and routes the operation through the registered connector. Existing provider-only deployments use the provider’s [computer catalog](https://github.com/mieweb/ozwell-computer/blob/main/docs/mcp-tools.json).

Ownership and local policy serve different purposes: the Orchestrator scopes
registrations and managed computers to the asserted owner ID; Neb chooses which
local APIs it exports, checks current OS session availability and enforces the
reverse-channel desktop lease. The current pilot has no device-specific WebAuthn
approval or bounded delegated grant. Enabling a local asset is not a remote grant,
and acquiring a lease does not broaden the owner's saved policy.

### One agent across devices and a virtual computer

With both modes enabled, keep the same trusted caller headers. Each JSON block
below is an MCP `tools/call` **`params` object**, not a raw HTTP request or a
complete JSON-RPC envelope. Replace target IDs and lease values with real responses.

First discover the registered devices and inspect each target's availability:

```json
{"name":"list_devices","arguments":{}}
```

```json
{"name":"device_status","arguments":{"device_id":"<desktop-device-id>"}}
```

```json
{"name":"device_status","arguments":{"device_id":"<shell-device-id>"}}
```

For a Neb device exporting an available desktop, acquire its lease, then use the
returned `id` as `lease_id` and the returned `fence` (7 is illustrative):

```json
{"name":"acquire_device","arguments":{"device_id":"<desktop-device-id>"}}
```

```json
{"name":"device_call","arguments":{"device_id":"<desktop-device-id>","name":"screenshot","arguments":{},"lease_id":"<lease.id>","fence":7}}
```

```json
{"name":"release_device","arguments":{"device_id":"<desktop-device-id>","lease_id":"<lease.id>","fence":7}}
```

A second Neb device exporting shell can report its OS account without a desktop
lease, including when its desktop is unavailable:

```json
{"name":"device_call","arguments":{"device_id":"<shell-device-id>","name":"run_command","arguments":{"command":"whoami"}}}
```

For a virtual computer, list existing allocations; create only if one is needed.
Look up the resulting `instance_id` in `list_devices` once the VM registers:

```json
{"name":"list_computers","arguments":{}}
```

```json
{"name":"create_computer","arguments":{"display_name":"Analysis workspace"}}
```

```json
{"name":"list_devices","arguments":{}}
```

Pass the VM’s `device_id` through the same `acquire_device`, `device_call`, and `release_device` sequence shown above. Keep each lease, screenshot, window, and job ID bound to its originating target.

### Revoke, disconnect and reconcile uncertain work

In the same administrative shell, revoke a registration with:

```bash
device_admin --user alice revoke <device_id>
```

Revocation is durable and closes its live reverse channel. A revoked connector
needs a new key/state and fresh enrollment to return; ordinary offline
registrations remain in inventory. Disconnects and reconnects invalidate old
lease generations. They do not automatically replay mutations.

Neb keeps up to 2,048 receipts and 64 MiB of serialized results per connection.
The browser viewer uses a separate sequence number for each operation within
its lease. Frames, input and viewer renewals do not consume this receipt cache.
When the count limit is reached or less than one full frame of space remains,
Neb stops admitting new requests, finishes pending calls and reconnects. Acquire
a fresh lease after reconnecting. The Orchestrator rejects a request larger
than 16 MiB before dispatch. If the request and the device's queued outbound
data together exceed 16 MiB, it returns `rate_limited` without sending the
request. Wait for the device to catch up before retrying that request.

A dispatched call that loses its result may have completed. Treat
`completion_unknown` as an operator reconciliation task, never a reason to repeat
a mutation. The broker records unfinished local HTTP and MCP desktop operations
as well as remote desktop operations, including viewer input. A restart with
unfinished work in this record blocks further desktop access until reconciliation,
even without a lease. The device can report `coordination.completion_unknown`
in this state. Viewer screenshots reserve the desktop while in flight but
leave no recovery entry.
If a local action reaches the desktop but fails before it can confirm the
result, the broker also blocks further desktop work. A failed read or a
request rejected before dispatch leaves the desktop available.

After stopping the daemon and verifying that the actual work has ended and the
desktop is idle, run this locally from the repository root:

```bash
node packages/neb/dist/device/reconcile.js \
  --state-file "$HOME/.config/nebuchadnezzar/device.json" --confirm-idle
```

Use the daemon's configured state path even in local-only mode, where the
identity file may be absent. The command requires its adjacent `.lease.json`
ledger. It takes the same connector identity lock, advances fencing and clears the
uncertain ledger. It cannot stop or undo work. Do not discard the identity or
ledger to bypass uncertainty; remove a stale `.lock` only after verifying that
its owner is no longer running. Windows power-loss durability remains a native
verification gate in the plan.

Neb also has a **local** emergency cut-off: `neb --emp` persists a latch, severs
reverse and local HTTP/WebSocket access and exits the daemon with code 70. A
latched restart exits 78. `neb --rearm` refuses while the owning daemon is
running; stop it, rearm locally, then restart manually. There is no remote EMP or
rearm API. The default latch is `neb.emp` beside the local token file; select the
same state paths as the daemon, or pass `--emp-file` explicitly. Independent
daemons need distinct token parent directories or explicit EMP files.

The monitor runs at a scheduled interval of about 100 ms plus request admission
checks; an event-loop stall can delay it. EMP does not roll back prior effects or
guarantee cancellation of detached commands or acquisitions, and is not a
security boundary against code already running as the same OS account. Rearming
does not reconcile uncertain desktop work. EMP applies to Neb, not a managed
ozwell-computer VM/container; use provider lifecycle controls for those.

### Standalone container and state recovery

From `packages/orchestrator/`, with `ORCHESTRATOR_TOKEN` set in `.env` or the environment:

```bash
docker compose -f compose.device.yml up -d --build
```

[compose.device.yml](../packages/orchestrator/compose.device.yml) runs one device-mode
Orchestrator, publishes `127.0.0.1:8080` by default and persists the whole SQLite
directory in `device-state`. For remote devices, set `ORCHESTRATOR_PUBLIC_URL`
to the HTTPS proxy origin in `.env`. For a same-host debug run, set
`ORCHESTRATOR_PUBLISH_PORT=8090` to publish on an alternate loopback port.
Compose uses the published port for its default local enrollment origin. The [X11 fleet deployment](https://github.com/mieweb/ozwell-computer/tree/main/orchestrator) maintains its provider-only Compose profile and observability assets.

For browser login, put the public HTTPS origin and the OIDC client settings in
the environment or the Compose project's protected `.env` file.
[Browser sign-in settings](#browser-sign-in-with-openid-connect)

To supply the client secret as a file, set
`ORCHESTRATOR_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret` and
mount the file at that path in the container. For example, save this override
as `compose.oidc-secret.yml` beside `compose.device.yml`. Use a source file
readable by the container's `node` user.

```yaml
services:
  orchestrator:
    secrets:
      - oidc_client_secret
secrets:
  oidc_client_secret:
    file: /etc/ozwell/oidc-client-secret
```

```bash
docker compose -f compose.device.yml -f compose.oidc-secret.yml up -d --build
```

Mount the SQLite parent directory, not just the database file. Make it writable
by the runtime account and retain journal/WAL files. Stop the process for a cold
backup, or use SQLite's consistent backup mechanism; copying only a live database
file can omit committed journal state. Restore the registry and protected
connector state deliberately, then inspect inventory and uncertain operations
before admitting desktop work. Unsupported storage must fail rather than fall
back to a fresh ephemeral registry. Keep independent installations' databases,
credentials and enrollment separate; matching owner labels do not federate them.

## Optional managed virtual computers

Set `PROVIDER_URI` to enable provisioning through Docker or opensource-server.
Without device mode, this is the existing provider-only Orchestrator; with device
mode, these tools coexist with registered devices. The provider is authoritative
for allocations, URLs, access tokens and owner metadata; the managed path does
not require an Orchestrator registry. Infrastructure attribution such as
`owner=email` is separate from the owner-ID checks made on every MCP request.

The management tools are:

- `list_computers`: returns the caller's computers and provider status without a
  readiness probe.
- `create_computer`: optionally accepts `display_name`; allocates and starts a
  virtual computer.
- `get_computer`: checks status/readiness for an `instance_id`.
- `start_computer`: starts a stopped computer. Calls on stopped computers return
  `computer_stopped`; use this tool before retrying.
- `destroy_computer`: deletes the computer **and its storage**.

Create, get and start poll provider state and `GET /health` for about 40 seconds,
returning `ready: false` if startup needs longer. Call `get_computer` again rather
than allocating a duplicate. Health is 204 once the X display is connected.
Results include `instance_id`, status, readiness and a token-bearing `viewer_url`
for the user to watch or take over. Treat that URL as a credential.

`ORCHESTRATOR_MAX_INSTANCES` limits each owner's allocations, including stopped
ones. A `quota_exceeded` response lists existing computers: reuse one, or destroy
one only after the user explicitly agrees. Ownership mismatches are reported as
`target_unavailable`. On a refused connection or proxy 503, the Orchestrator
checks provider state and reports `computer_stopped` when appropriate.

For a registered VM, Orchestrator resolves the owner and routes the tool call over its authenticated Neb connection. The appliance retains its local Desktop, browser, shell, and update services. For an existing provider-only deployment, Orchestrator reuses the authenticated instance MCP client and per-agent session. The trusted gateway supplies a distinct `X-Ozwell-Agent-Name` to distinguish participants.

Each proxied call has an 11-minute HTTP timeout. `run_command` waits at most 50
seconds (`wait_ms`, default 25 seconds), then returns a running job for
`command_output` polling. Command lifetime is separate: `timeout_ms` defaults to
one hour and permits up to 24 hours. Follow job/output receipts rather than
resubmitting the command after a wait response or uncertain result.

## Managed deployment and configuration

Unless stated otherwise, commands in the remaining sections run from
`packages/orchestrator/` at the repository root. For a fresh shell, start with
`cd packages/orchestrator`. These deployment commands describe provider-backed computers;
device mode persists an owner registry by default. Operator-managed legacy fleets can select ORCHESTRATOR_DEVICE_MODE=false.

```bash
npm ci
cp .env.example .env   # then edit
npm start
```

`npm start` reads `packages/orchestrator/.env` if it exists (git-ignored). Variables already set in
the environment take precedence.

| Variable | Default | |
|---|---|---|
| `PROVIDER_URI` | required in provider-only mode; optional in device mode | provider and its settings; the scheme selects the provider |
| `ORCHESTRATOR_TOKEN` | (required) | pre-shared key; Ozwell sends `Authorization: Bearer <psk>` |
| `ORCHESTRATOR_AUTH_DISABLED` | `false` | provider-only development escape hatch; no PSK, so any caller can claim any user. Rejected in device mode |
| `ORCHESTRATOR_HOST` / `ORCHESTRATOR_PORT` | `127.0.0.1` / `8080` | listen address |
| `TOOL_CATALOG` | provider plugin MCP tool catalog | optional path to the proxied tool definitions |
| `ORCHESTRATOR_MAX_INSTANCES` | unlimited | computers each user may have |
| `COMPUTER_FRAME_ANCESTORS` | none | origins (e.g. `https://app.example.com`) allowed to embed the viewer in an iframe; passed to computers when they are created as `OZWELL_COMPUTER_FRAME_ANCESTORS`, so existing computers keep their value |
| `LOG_LEVEL` | `info` | |
| `ORCHESTRATOR_INTERNAL_HOST` / `ORCHESTRATOR_INTERNAL_PORT` | `127.0.0.1` / off | private listener for `/metrics` and `/health`, including in device-only mode. A provider also enables `/sd` and `/instances/:id/metrics` |
| `ORCHESTRATOR_INTERNAL_TOKEN` | none | bearer token for all internal routes except `/health`. Required off loopback |
| `ORCHESTRATOR_SD_ADDRESS` | the internal host:port | address vmagent uses to reach the internal listener |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `_LOGS_ENDPOINT` | off | OTLP (HTTP, protobuf) export of traces and the orchestrator's logs |
| `ORCHESTRATOR_LOG_SHIP_URL` | off | VictoriaLogs `…/insert/journald/upload`: pull every computer's journal there |
| `ORCHESTRATOR_TRACE_SHIP_URL` | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | VictoriaTraces `…/insert/opentelemetry/v1/traces`: pull every computer's spans (`GET /api/v1/traces`) there, tagged `ozwell.instance_id`; `off` disables it |
| `ORCHESTRATOR_LOG_POLL_MS` / `ORCHESTRATOR_OP_TIMEOUT_MS` | `5000` / `600000` | log pull interval; operation timing timeout |

Configure the workspace MCP server as `http(s)://<orchestrator>/mcp`
(Streamable HTTP) with `Authorization: Bearer <psk>` and trusted
`X-Ozwell-User-Id` / `X-Ozwell-Agent-Name` headers as described above. Put TLS in
front of remote access. This custom-header pilot is not the planned OIDC/MCP
OAuth integration for general clients.

### Fleet deployment and operational tools

The X11 repository maintains the Docker and opensource-server plugins, deployment stack, dashboards, alerts, browser integration and appliance updates. The provider plugin exposes `providerFactories` keyed by URI scheme and a `catalog` of appliance MCP tools. For managed device enrollment its `create` method receives `{id, owner, displayName, enrollment: {origin, token}}`. It passes that invitation privately to the new appliance. Providers can implement `stop` to expose `stop_computer`. [X11 appliance and fleet deployment](https://github.com/mieweb/ozwell-computer/tree/main/orchestrator)

Use `ozwell-orchestrator admin list`, `admin create`, `admin update` and `admin delete` for operator management. The admin command reads the same environment as the service. In device mode, use the **same** registry (`ORCHESTRATOR_DATA_DIR` or `DATABASE_URL`) and `ORCHESTRATOR_PUBLIC_URL` for allocation changes so the service can route the new desktop to its owner. `ozwell-orchestrator device-admin` issues physical-device invitations and inspects or revokes registrations.
