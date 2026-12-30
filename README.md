# AbeleNode

AbeleNode is a daemon on your development machine for running coding-agent sessions
in isolated Git worktrees. Its control surface is the
[Abele Obsidian plugin](https://github.com/dudaanton/abele-obsidian-plugin), through
an authenticated WebSocket client API. Plugin UI availability depends on the plugin
version; this repository supplies the daemon, protocol and client libraries.

**Early software.** Local-token control stays loopback-only. Node-side paired WSS
through Tailscale Serve is available but separately enabled; use the plugin’s
**Pair remote node** action with an invitation. Claude Code execution works with
explicitly tested CLI versions;
the pi SDK provider is available and capability-gated;
see [pi configuration and limits](docs/pi.md). The experimental
[Codex integration](docs/codex.md) is available on macOS after doctor verifies
policy, the user's existing Codex login and model availability. Codex is discovered
automatically and uses its own configured/built-in default model; override with `--codex-model`,
or disable with `--no-codex`. Codex execution
on Linux and Windows is unavailable. Native Windows installation is pending validation in the Windows workflow. See
[remote access, pairing and revocation](docs/remote-access.md).

Language intelligence (definition, diagnostics, and private server installation) is available
through the node API; see [language servers](docs/lsp.md).

Local admission verifies a fresh server proof before disclosing the saved token.
Upgrade daemon and plugin/client together; auth-first legacy admission is refused.
Existing registrations and tokens need no reconfiguration. See the
[local handshake and threat model](docs/security.md#server-proof-before-local-token-disclosure).

## What works today

- Durable sessions, event history, queued follow-ups, reconnect/replay and
  retry-safe mutation receipts, backed by SQLite.
- Multiple projects, managed Git worktrees and branches, exclusive session leases,
  durable provisioning/removal jobs and restart reconciliation.
- Supervised Claude Code turns: streaming text/tool events, allow/deny/expiry
  approvals, interruption, process-group cleanup and explicit native-session resume.
- Long-lived Claude sessions: one process per owner chat that keeps background tasks,
  monitors and subagents across turns, per-session model, effort, account and
  permission mode, interrupt and hard stop, compaction with continuation and a context
  meter. They keep running through a node restart or update, and owner sessions can list
  and write to each other through the node. See
  [long-lived Claude sessions](docs/claude-sessions.md).
- One transcript vocabulary for every agent, shaped after ACP `session/update` (messages,
  thoughts, tool calls with diffs, plan, mode, usage, compaction) and a per-session list of
  the agent's "/" commands. See [session updates](docs/session-updates.md).
- Client chat letters carry display-only sender references, run in separate turns,
  and journal reply mappings for other devices. See [the letters API](docs/session-letters.md).
- Supervised pi SDK turns using the same queue, journal, approvals and native-file
  resume flow; per-feature capability gates and local model configuration apply.
- Node-side delegation with owner-approved controller grants, isolated child workspaces,
  structured durable mailboxes and retry-safe creation. The plugin tool integration
  is separate; see [delegation API and limits](docs/delegation.md).
- Workspace browsing, file/content reads, Git history, retained immutable diffs
  and anchored review comments submitted as session inputs.
- Opt-in external-worktree discovery and versioned repository reads: frozen trees,
  working observations, comparisons, blame, bounded node-side search, change
  notifications and a numbered change stream that lets a client patch its file tree
  in place instead of rereading it. See [repository API and bounds](docs/repository-view.md).
- Bounded UTF-8 file editing/creation with content-version checks, durable save
  receipts, protected recovery copies and explicit restore. See [editing](docs/editing.md).
- Owner git writes on a worktree that may be edited: stage, unstage, confirmed discard,
  commit as the worktree's git identity, update from the base branch by rebase (conflicts
  reported as data, abort/continue), push (with an explicit lease after a rebase), fetch,
  branch creation, and branch/upstream/remote information. See
  [git writes](docs/repository-git.md).
- Per-installation tokens, revocation, status/doctor commands and macOS LaunchAgent
  installation. Offline tests use a non-executing fake provider and fake CLI fixtures.
- Separately enabled paired WSS through Tailscale Serve, owner-confirmed device keys,
  node-key pinning, revocation and explicit migration/recovery. The node-side client
  API and the plugin’s **Pair remote node** action are available. Real phone pairing
  remains unverified here.

Git-mutation UI in the plugin depends on its version. Live steering, AskUserQuestion, persistent always-allow,
exhaustive child history and readable thinking are **not supported**. An experimental
[debugger probe](docs/debug-probe.md) exercises synthetic JS/TS/Python targets; it is
not a usable debugger release or plugin debugger UI. Separately,
[gated debugger infrastructure](docs/debugger-v1.md) provides shared authorization,
[agent tools and passive timers](docs/debugger-agent-tools.md); real profiles still
require their audit/application gates. Over that infrastructure, [recorded runs](docs/trace.md) take values whole at record points and keep them as
runs on disk. [Saved requests](docs/http.md) are files in the project, sent from the node and
kept with their answers, keys blanked. A worktree is isolation for Git state,
not an OS sandbox for agent tools.

## Whole-computer access

A compatible plugin can grant a chat access to files and commands on a macOS or
Linux node. Actions run as the daemon account and can use folders outside the
node’s project registry. In Docker, access is limited to the container’s
filesystem, mounts, and account. The plugin handles approval before dispatch.
See [Host access](docs/host-access.md) for permissions, recovery, and limits.

## Repository view

A compatible plugin can browse registered Git projects through the node: select a
root or managed worktree, inspect branches/tags and frozen commits, read files and
history, compare versions, view blame, and search on the node. **Working tree** also
shows staged, unstaged and untracked changes. It is an observation, not an atomic
snapshot; if files change during a read, refresh instead of assuming the old view
still describes the disk. Retained file/patch identities refer to exact bytes until
they expire. Plugin UI availability depends on the installed plugin version.

External linked worktrees are hidden by default. Enable **external repository
access for the project** to discover and browse them; this does not adopt them as
managed workspaces or allow agent execution. They remain read-only until an owner
**separately approves editing for that exact worktree identity**. Revoke editing to
stop further saves; disabling project external access also clears editing approvals
and invalidates pending reads and retained external content. Replacing a worktree
never transfers its approval to the replacement.

Saving changes only the current working file, with an exact-content precondition
and a durable operation ID. Historical versions are read-only. Conflicts require
review; an `outcome_unknown` save must not be retried with a new operation ID.
Recovery copies support explicit restore, subject to retention. Git writes (stage,
commit, update from base, push and the rest in [git writes](docs/repository-git.md))
need the same editing permission and run as explicit owner actions with durable receipts.
There is **no checkout of existing branches, bare force push or generic shell operation**.

Automatic file display stops at 1 MiB; an explicit larger load can read up to
16 MiB. Search skips binary files and files over 1 MiB, and reports incomplete
coverage when its file/byte/match/deadline limits are reached. Large trees and
results are bounded and paged. Ignored files are excluded unless explicitly
requested; symlinks, submodule contents and Git metadata are not browsable.

All confirmed owner installations have node-wide authority: project opt-in is
not a per-device or per-chat access restriction. Chat read/edit grants and approval
of an agent's exact edit proposal belong to the plugin, separately from human
browsing and worktree approval. Already delivered content cannot be recalled from
client/chat history. Filesystem checks are not an OS sandbox or protection against
an adversarial same-user parent-directory swap.

See [repository permissions, APIs and precise limits](docs/repository-view.md) and
[durable editing and recovery](docs/editing.md).

## Requirements

- Node.js **>=22**, as declared in `package.json`; use **22.23.2** and npm **10.9.8**
  for the tested toolchain. The daemon uses experimental built-in `node:sqlite`.
- Git at `/usr/bin/git`, with worktree and `--path-format` support (Git 2.31+).
- Native deployment is the main path; macOS is the primary tested native host.
  The offline suite also runs on Linux, with POSIX metadata checks in place of macOS
  attribute tools. Linux service/container examples are provided; native service
  and real-provider acceptance on Linux remain unverified.
- For real execution: your own installed, authenticated Claude Code CLI,
  **2.1.285 or 2.1.291**. Newer versions are refused until tested. Pi uses the pinned
  SDK dependency with your local model configuration/authentication; inspect its
  feature gates before relying on unverified behavior. No external provider CLI
  installation is required for SDK hosting.
- For remote control: an installed, logged-in Tailscale client, MagicDNS, HTTPS
  certificates and verified access policy. Real mobile integration and device-key
  persistence remain deployment checks; see [remote access](docs/remote-access.md).

## Quick start: without Docker (recommended)

Install Node.js **22.23.2** and Git **2.31+** first, then run as your ordinary user:

```sh
curl -fsSL https://raw.githubusercontent.com/dudaanton/abele-node/main/install.sh | sh
```

**Read [the script](install.sh) first** before piping downloaded code into a shell.
It downloads a platform-specific GitHub release, verifies its SHA-256 checksum,
supports macOS arm64 and Linux arm64/x64, installs under `$HOME/.local`, and starts a macOS LaunchAgent or Linux user service.
It does not install Node, provider CLIs or credentials. Linux requires a running
systemd user manager; use `sh -s -- --no-service` instead of `sh` above for a
foreground-only installation, then run `abele-node start` yourself.
Switch an existing installer deployment without reinstalling or downloading:

```sh
abele-node service status             # foreground or background, ownership and running state
abele-node stop                       # stop a foreground daemon before enabling
abele-node service enable             # register, start and verify the background service
abele-node service disable            # stop/unregister; retain all state
abele-node start                      # foreground after disable; service-aware while enabled
abele-node --help                     # or: abele-node service --help
```

Service changes preserve the installer's ownership record and update mode, refuse
foreign/modified service files, and are idempotent. `install` is a deprecated alias
to `service enable` in installer deployments; source/manual installs retain the
legacy macOS setup. Unknown options such as `start --background` are rejected—use
`service enable`, not a background flag.
See [installer options and the manual source path](docs/install.md).

With `$HOME/.local/bin` on your PATH:

```sh
abele-node token create desktop
abele-node status
abele-node doctor
```

In the plugin, open **Abele Settings → Nodes** and fill in:

- **Label:** any name you like.
- **URL:** `http://127.0.0.1:7777` (use the port printed by `token create` if different).
- **Installation token:** the token printed by `token create`.

Click **Add node**. The token is shown **once**; keep it only on this device, never
in synced notes or settings. You do not need to paste an installation ID or node ID.
CLI output is plain text by default; add `--json` only for scripts.
For a phone or remote desktop, use **Pair remote node**, not this loopback URL;
see [remote access](docs/remote-access.md).
See [installation](docs/install.md) for exact configuration, service examples,
upgrades, backups and troubleshooting. A missing/incompatible CLI does not prevent
startup or fake-provider use.

## Quick start: Docker

Docker is an optional isolated runtime, not a way to reuse your host's macOS CLI.
The image contains Node, Git, the daemon and SDK resources, **no external provider
binary or credentials**.
From this checkout:

```sh
docker compose -f docker-compose.example.yml up -d --build
docker compose -f docker-compose.example.yml exec abele-node \
  node packages/node-daemon/dist/cli.js status
docker compose -f docker-compose.example.yml exec abele-node \
  node packages/node-daemon/dist/cli.js token create desktop
```

The default published port is only `127.0.0.1:7777`. State and managed workspaces
have separate persistent volumes. For released images, use `up -d --no-build`
instead (after an image has been published). Read [Docker deployment](docs/docker.md)
before mounting repositories, CLIs or credentials. This example provides local-token
access only; it does not configure the paired listener or Tailscale Serve.

## Security and threat model

Keep both daemon listeners on loopback. There is deliberately no native bind-address
option. Never expose the local-token listener through a LAN listener, tunnel or
reverse proxy. Remote control uses only the separately enabled paired backend through
tailnet-only Tailscale Serve, never Funnel; tailnet membership alone does not authorize
a device. See [remote access](docs/remote-access.md) before enabling it. TLS trusts
the local Serve process and PKI; this is not end-to-end encryption against a relay.
The Docker-only forwarder requires the loopback port binding in the example. It
preserves Host, Origin and authentication checks, but peers on its container network
can reach it: that network must remain private.

Tokens grant control of this user's node, projects and sessions; they are not
per-project permissions. State is private to the OS user but **not encrypted at
rest**. Agent tools run as that user and can access more than their worktree.
Repository trust, permission receipts and filesystem checks do not replace an OS
sandbox. See the retained [security/threat model](docs/security.md) for admission,
revocation, Git/file boundaries, configuration policy, cleanup and durability limits.

## Development

```sh
npm ci --ignore-scripts
npm run types
npm test                       # builds first; fake SDK/CLI, at most two workers
npm run test:installer         # production tarball + local HTTP server; temporary HOMEs
npm run build
npm run format:check
node --test probes/approval-mcp.test.mjs probes/echo.test.mjs
node --test probes/debug-*.test.mjs # fake DAP/process tests; no adapter installation
```

`.npmrc` enables `legacy-peer-deps` to work around an npm 10 optional-peer resolver
failure with the pinned Vitest toolchain. Dependencies are exact pins recorded in
`deps.yaml`; install scripts are not needed. Manual provider probes and
`acceptance:stage3` consume model quota and are **not** part of CI or normal tests.
The public probes provide generic CLI/SDK examples, synthetic debugger fixtures and
model-free MCP/transport/lifecycle tests; generated research evidence stays local.
`npm run acceptance:stage4b` verifies editing/restart/restore offline with fake providers.
`npm run acceptance:pi` verifies SDK sessions/restart/cleanup with a fake SDK host;
explicit live acceptance consumes model quota and is not a CI operation.
`npm run acceptance:remote` verifies paired-device flows offline without changing
live Tailscale configuration. It does not establish real mobile interoperability.
`npm run acceptance:delegation` verifies offline delegated completion/replay, mailbox
isolation, human transcript access and creation retries using fake providers.
The [debugger scratch installer](docs/debug-probe.md#manual-real-adapter-check) is
manual-only, excluded from CI and from the published image.

The workspace packages separate protocol, channel server/client, node core/client,
daemon, provider-neutral contracts and Claude/pi/Codex adapters. `@abele/node-client` requires a device-local transactional
`ClientStore`; `MemoryClientStore` is only for tests. Paired access also requires a
transactional, device-local `DeviceKeyStore`; private keys must not be synced. The
libraries are source/local workspace artifacts (currently version `0.0.0`), not
published npm packages.

## License

[GPL-3.0-only](LICENSE), the same license family as the Abele Obsidian plugin.
Provider CLIs and services have their own licenses and terms.
