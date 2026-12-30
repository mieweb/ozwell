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

The worker sends a per-process UUID in `Agent-Id` and the local name (up to 64 characters) in `Agent-Name` to the API. Set `OZWELL_AGENT_ID` to reuse an identity across restarts. Give concurrent workers distinct IDs, even when they use the same registration. The API host must forward the identity to attribute computer tools.

### Configuration

Profiles live in `$XDG_CONFIG_HOME/ozwell/agents/<name>/registration.json`, defaulting to `~/.config/ozwell` on Unix and `%APPDATA%\ozwell` on Windows. `OZWELL_CONFIG_DIR` overrides the Ozwell configuration directory. Give each service account its own configuration directory. The CLI writes the agent key and local worker token to the profile. The parent key is used only for registration.

## Share a device with Neb

```sh
npx ozwell neb
npx ozwell neb configure
npx ozwell neb --help
```

**First start.** Run `npx ozwell neb` and enter the HTTPS address of your Orchestrator. Open the displayed address, sign in, and choose **Add device**. Paste its pairing link or copied curl command at the hidden terminal prompt. You can also paste a pairing link directly at the first prompt. On a graphical machine the CLI tries to open the dashboard for you. For unattended first-time setup, supply `--orchestrator <url> --enrollment-token-file <path>`. Neb uses `POST /device/v1/enroll` once, then connects to `/device/v1/connect`. Local tests can use HTTP on `127.0.0.1`, `localhost` or `[::1]`. Use HTTPS elsewhere.

**Later starts.** Run `npx ozwell neb` as the same OS user. Neb reconnects to the Orchestrator saved by the installer or a previous CLI pairing. Ctrl+C stops the running daemon and preserves the registration. Bare `npx ozwell` does the same thing. To use only the local service for this run, use `npx ozwell neb --local-only`.

Neb stores two different things in `~/.config/nebuchadnezzar/`. `sharing.json` records which desktop, shell, and files you chose to share. `device.json` holds the paired Orchestrator address and the device's private identity. Keep this file private. The `127.0.0.1:2069` address in the logs is the local diagnostics page. The `neb.channel.connected` log entry identifies the Orchestrator once it accepts the connection.

On first use, the CLI installs the pinned Neb runtime into the OS user's cache and checks the archive's SHA-512 digest. Agent-only hosts use the agent commands independently of that installation. The device daemon is developed in [ozwell-computer](https://github.com/mieweb/ozwell-computer/pull/80).

### List devices or sign in from a trusted operator host

On a host that already has the Orchestrator service credential in `ORCHESTRATOR_TOKEN`, choose the user with `--user` or `OZWELL_USER_ID`. Use a trusted HTTPS origin, or HTTP on loopback for local testing.
The CLI sends the same value in `User-Id` and `X-Ozwell-User-Id` for compatibility with older Orchestrators.

```sh
ozwell devices list --server https://orchestrator.example.org --user alice
ozwell devices login --server https://orchestrator.example.org --user alice
```

`list` prints device IDs, names and online status as JSON. Open the one-time link from `login` in a private browser window to manage that user’s devices. Keep the link out of logs and chat. Leave the service credential on the operator host. The device itself needs only the Neb pairing steps above.

## Development and releases

```sh
npm ci
npm test
node bin/ozwell.mjs --help
```

`bin/ozwell.mjs` and `src/cli.mjs` own the public command line. The package manifest here sets the npm version and executable mappings. Releases before 0.2.0 were built in `mieweb/ozwell-computer`.

For a release, commit the version and lockfile to `main`, tag that commit `v<version>`, and push the tag. Run the **Publish to npm** GitHub Actions workflow on that tag. The workflow checks the version and tag, tests the CLI, and publishes with provenance using npm trusted publishing. The npm package maintainer configures `mieweb/ozwell` and `publish.yml` as the trusted publisher. A tag can also be tested directly with `npx --yes github:mieweb/ozwell#v0.2.0 --help`.
