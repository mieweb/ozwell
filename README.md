# Ozwell CLI

This repository is the source for the public [`ozwell` npm package](https://www.npmjs.com/package/ozwell). Use it to register an agent with an Ozwell API, run a worker on a particular host, or share a device through Neb. It requires Node.js 24 or later and npm.

## Run an agent on a server

Run these commands on the host that should receive work, as the OS user that will own the worker. Save a definition as `notes.yaml`:

```yaml
name: Notes
instructions: Summarize the notes supplied in each request.
```

Replace the example URL with the base URL of an Ozwell **API server** that supports agent registration. The CLI prompts privately for your parent API key. Automation can supply it in `OZWELL_API_KEY`.

```sh
npx ozwell agent create --server https://api.example.org --file notes.yaml
npx ozwell agent run notes --port 8787
```

The first command registers the definition and saves an agent-scoped key for this OS user. The filename supplies the local name, which you can override with `--name`. The second command starts a foreground HTTP worker on `127.0.0.1:8787`. It accepts prompts and calls your chosen API with the agent's key. The API applies the registered instructions, model, and server-side tool policy. For unattended operation, run the same command under your service manager with the same OS user. With no `--port`, the worker prints the port assigned at startup. [Ozwell Agent Registration API](https://github.com/mieweb/ozwellai-api/blob/main/docs/backend/agents.md)

### Send work

`GET /health` returns HTTP 204 when the worker is listening. `POST /run` accepts a JSON prompt and returns the Ozwell chat completion. Local clients authenticate with the generated `runnerToken` from the private registration profile. You can also set `OZWELL_RUNNER_TOKEN` in the worker and client environments to the same secret. With that environment variable set:

```sh
curl --fail-with-body http://127.0.0.1:8787/run \
  -H "Authorization: Bearer $OZWELL_RUNNER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Summarize these notes: The inspection is complete. The report is due Friday."}'
```

Each prompt starts an independent request. Stop the worker with Ctrl+C or SIGTERM. Its saved registration can be used on the next start.

### Configuration

Profiles live in `$XDG_CONFIG_HOME/ozwell/agents/<name>/registration.json`, defaulting to `~/.config/ozwell` on Unix and `%APPDATA%\ozwell` on Windows. `OZWELL_CONFIG_DIR` overrides the Ozwell configuration directory. Give each service account its own configuration directory. The CLI writes the agent key and local worker token to the profile. The parent key is used only for registration.

## Share a device with Neb

```sh
npx ozwell neb
npx ozwell neb configure
npx ozwell neb --help
```

**First start.** Run `npx ozwell neb` and enter the HTTPS address of your Orchestrator. Open the displayed address, sign in, and choose **Add device**. Paste its pairing link or copied curl command at the hidden terminal prompt. You can also paste a pairing link directly at the first prompt. On a graphical machine the CLI tries to open the dashboard for you.

**Unattended startup.** Save a [sharing policy](docs/neb.md) as the OS user who will run Neb, even for `--local-only`. For example, `npx ozwell neb configure --share none` enables diagnostics only. For first-time pairing, also supply `--orchestrator <url> --enrollment-token-file <path>`.

**Later starts.** Run `npx ozwell neb` as the same OS user. Neb reconnects to the Orchestrator saved by the installer or a previous CLI pairing. Ctrl+C stops the running daemon and preserves the registration. Bare `npx ozwell` does the same thing. To use only the local service for this run, use `npx ozwell neb --local-only`.

**View the desktop.** Share **Desktop**, keep the computer unlocked, and choose **Open desktop** next to the online device in your Orchestrator dashboard. The viewer starts with input off. Choose **Enable control** to click, scroll or type. Press Escape to stop sending input, or pause viewing to free the desktop for an agent. The [Orchestrator relay](docs/orchestrator.md#relay-a-desktop-through-the-firewall) uses Neb's outbound connection. Keep port 2069 private.

For the [local viewer](docs/neb.md#view-and-control-a-desktop) and diagnostics on the same computer, use `npx ozwell neb --local-only --open`. Add `--view-only` to disable browser control.

Neb stores two different things in `~/.config/nebuchadnezzar/`. `sharing.json` records which desktop, shell, and files you chose to share. `device.json` holds the paired Orchestrator address and the device's private identity. Keep this file private. The `neb.channel.connected` log entry identifies the Orchestrator once it accepts the connection.

The CLI depends on an exact release of `@mieweb/neb`. npm installs that runtime alongside the CLI. Neb runs under the OS user who enrolled the device and uses that user’s saved sharing choices. [Neb guide](packages/neb/README.md)

## One Orchestrator for personal devices and cloud desktops

Orchestrator authenticates users, enrolls devices and routes tool calls over outbound connections. On a personal machine, the owner chooses desktop, shell and file access. A cloud X11 appliance also registers a device ID. Its provider manages creation, start, stop (where supported) and destruction. Agents discover either device with `list_devices`, acquire its desktop with `acquire_device`, pass the lease ID and fence to `device_call`, and finish with `release_device`. [Orchestrator guide](docs/orchestrator.md) · [X11 appliance](https://github.com/mieweb/ozwell-computer)

## Development and releases

```sh
npm ci
npm run build --workspace @mieweb/neb
npm test
node bin/ozwell.mjs --help
```

`bin/ozwell.mjs` and `src/cli.mjs` own the public command line. The package manifest here sets the npm version and executable mappings. Releases before 0.2.0 were built in `mieweb/ozwell-computer`.

For a release, commit the version and lockfile to `main`, tag that commit `v<version>`, and push the tag. Run the **Publish to npm** GitHub Actions workflow on that tag. The workflow checks the version and tag, tests the CLI, and publishes with provenance using npm trusted publishing. The npm package maintainer configures `mieweb/ozwell` and `publish.yml` as the trusted publisher. A tag can also be tested directly with `npx --yes github:mieweb/ozwell#v0.2.0 --help`.

Neb and Orchestrator have independent versions and npm packages. Tag the corresponding main commit `neb-v<version>` or `orchestrator-v<version>` and select the component in **Publish a scoped runtime**. Configure npm trusted publishing for each scoped package from `mieweb/ozwell` and `publish-runtime.yml`. Publish the pinned `@mieweb/neb` version before releasing the public CLI or appliance that consumes it. Signed installer templates have their own release manifest. Package CI installs all three candidate tarballs into a clean directory and pairs through `npx ozwell neb`.

### Exercise the candidate packages together

The [package test workflow](.github/workflows/test.yml) builds the three tarballs and installs them in a fresh directory. From that directory, run `node /path/to/ozwell/scripts/check-packed-pairing.mjs`. The check starts a temporary Orchestrator, pairs the installed CLI through `npx --offline ozwell neb`, and confirms a shared shell runs as the provisioning user. Test identity and sharing files live in a temporary directory.

On a consenting test Mac or Windows PC, pass `locked` or `available` to exercise the real OS session. The available check reads the window list and releases the lease. Pass `transition` to hold that lease while the operator locks the machine. Wait for the ready message, then lock the screen. The check confirms a second window-list call is denied while the shell still reports the provisioning user. For that manual check on macOS, `PACKED_TEST_CUA_SOCKET` can point to a private socket served by the signed Cua Driver helper. The local harness authenticates as the temporary owner `packaged-owner` with a generated bearer token. It needs no production credentials. To include an X11 appliance, set `PACKED_X11_PROVIDER_MODULE` to the built appliance plugin, `PACKED_X11_PROVIDER_URI` to a local Docker provider URI with an explicit test image, and `PACKED_TEST_PORT` to a port available on the host. The appliance must reach the same loopback Orchestrator origin from inside its network namespace (the macOS test used a guest-loopback forward). The check creates one temporary instance, verifies exclusion through its instance alias and direct HTTP endpoint, cycles its power, and destroys it.
