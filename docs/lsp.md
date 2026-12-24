# Language servers on the node

Install servers privately, without sudo or global npm installs:

```sh
abele-node lsp install typescript eslint
abele-node lsp install --popular
abele-node lsp status
abele-node lsp status --json
```

With no language arguments, `abele-node lsp install` installs the same set as `--popular`.
Installer-supplied global options are accepted after subcommand arguments.

`javascript` is an alias for `typescript`. Supported languages are TypeScript/JavaScript,
Python, Rust, Go, JSON, YAML, CSS, HTML, Bash, and ESLint diagnostics. Go installation is
skipped with an explanation when Go is absent. Rust binaries support macOS and Linux on
arm64 and x64. All commands accept `--state-dir`.

Discovery checks the node's private installation first, then PATH. Status includes the
executable, its reported version (or `unknown` if unsupported), and found/missing state.
Unchecked versions are shown as `version not checked` in human output. If a rustup proxy
has no usable rust-analyzer component, status reports it missing and suggests
`rustup component add rust-analyzer`.
ESLint status also checks the current project: its own `node_modules/eslint` and configuration
are required. Installing the ESLint server does not install ESLint into a project or change
its configuration. Missing project ESLint does not prevent TypeScript features.

Language servers that can execute project code require the existing project trust to be
`trusted`. This covers ESLint (configuration and plugins), TypeScript/JavaScript (tsserver
plugins), Python (project-selected interpreters), Bash (external shell tools), Go (toolchains),
and Rust (build scripts and procedural macros). JSON, CSS, HTML, and YAML servers only consume
project data and remain available in untrusted folders.

The owner grants or revokes trust with the existing journaled protocol method
`project.trust({ project_id, trust: 'trusted' | 'untrusted' })`; the plugin uses
`NodePathClient.trust` (`nodePath.trust`). Workspaces and worktrees use their owning project's
trust. No trust is inferred from opening a folder, installing a server, or requesting
diagnostics. Revocation stops active gated servers and clears their diagnostics.

Language analysis requires read access to the selected workspace or worktree, independently
of repository edit approval. External linked worktrees require external-read access and use
their own files and dependencies. Root identity, relative paths, and symlink confinement are
checked for reads, queries, agent tools, and diagnostic refreshes. This grants no write access;
servers that execute project code still require the owning project's trust.
Chat execution grants and provider tool approvals are separate from the repository edit
approval used for manual file writes. Direct LSP calls require neither of those grants;
agent LSP tools retain their existing execution checks.

Root-scoped `lsp.v1.status` includes `reason: 'untrusted_folder'` for gated servers when trust
is absent; `found` still reports installation availability. Blocked servers are not started,
even for version probes (`version` is null). Opens return no gated servers, diagnostics are
empty for those servers, and language queries report `untrusted_folder`. The same rule covers
agent tools, turn refreshes, diagnostic pushes, and crash restarts. Existing owners must have
explicitly marked the project trusted for these servers to run.

Root-scoped status also includes the last failed analysis request in the affected server's
`diagnostic` field, for example `lsp_document_limit`, `lsp_process_limit`, `output_limit`, or
`lsp_timeout`. `found` still means the executable was discovered, not that analysis succeeded.
This bounded in-memory history clears when the failed document opens successfully or its
root is released. Unscoped CLI status remains installation discovery; live crash/restart and
memory-limit notices are also published through `lsp.status` events.
New analysis failures also emit `lsp.status`, including failures during background refresh;
repeating the same failure for the same document is deduplicated until recovery.

Private npm installs use `--ignore-scripts`, exact versions, and separate prefixes inside
the node state folder. Pins: typescript-language-server 4.3.4, TypeScript 5.9.3, pyright
1.1.396, vscode-langservers-extracted 4.10.0 (ESLint/JSON/CSS/HTML), yaml-language-server
1.17.0, bash-language-server 5.4.3. Go uses `gopls@v0.17.1`. Rust uses the rust-analyzer
2025-02-10 release; compressed binaries must match the SHA-256 hashes recorded in the node.
These are optional runtime installations, not new node package dependencies.

A server starts when a supported document opens or a language query needs it. Devices and
sessions share one process per server and canonical root; ESLint runs alongside TypeScript.
Servers stop after 30 minutes without owned documents or active queries.
A subsequent query reopens them from disk. Configure `ABELE_LSP_IDLE_MS` (default 1800000)
and `ABELE_LSP_MEMORY_MB` in the node environment. The latter caps each server's complete
process tree: by default one quarter of machine RAM, between 1024 and 6144 MB. JavaScript
and TypeScript worker heaps use half that budget (up to 3072 MB by default). For example, a machine with
24 GB or more RAM gets a 3072 MB heap and a 6144 MB tree cap. Explicit positive memory
settings override the tree budget. There are at most 16 server processes and 64 documents per server, with a 512 KiB file
limit. JS heaps and TypeScript worker heaps are limited; total process-tree RSS is checked
every five seconds. Shutdown stops the server's process group, including child workers.
A crash restarts once and reopens documents; a second crash is reported through `lsp.status`
with its exit code, signal and bounded error lines from stderr (common credential fields redacted).
A memory watchdog stop is reported separately, with the limit and the setting to raise it;
it does not consume the crash retry. Restart analysis (an explicit document open) restarts a
failed slot. Queries alone preserve its failure. Idle eviction also resets the lifecycle.

Protocol capability `lsp_v1` exposes versioned `lsp.v1.status`, `install`, `open`, `close`,
`definition`, `hover`, `references`, `symbols`, `diagnostics`, and `cancel`. Document methods
take exactly one of `workspace_id` or `worktree_id`, and a relative `path`. Positions and
ranges use zero-based UTF-16 offsets. `open` accepts optional full text and a monotonically
increasing version; call it again to update a document. Each connection counts its own versions:
agent turns and other clients do not advance them. Without text, it reads the current
file using the existing confined file API. Symlinks and traversal are rejected. Definitions
and references outside the root are omitted, including dependency definitions outside it.
Server result URIs are canonicalized before confinement so macOS path aliases and case
spellings of the same file map back to its canonical relative path. Document requests still
reject symlinks; canonicalizing a server result never permits a target outside the root.
Document cache keys also use canonical relative paths, including on case-insensitive disks.
Server-initiated workspace edits are refused.

Monorepos use the selected worktree as the server root and working directory. TypeScript
discovers nested tsconfig files, shared extends and project references; a root solution
config with `files: []` does not prevent analysis of an opened package file. Root-hoisted
dependencies and workspace source-package links are supported. The 64-document limit counts
open buffers per server, not the files in its project graph. At the limit, the least recently
used file that no client has open is closed to make room; the process limit counts
server/root pairs, not workspace packages. The 512 KiB limit applies to each opened document.

Diagnostics are asynchronous pushes in the catalog stream (`lsp.diagnostics`) and a cached
per-file pull via `diagnostics`. Open the file first and listen for pushes to receive the
initial analysis; a pull immediately after open can still be empty. TypeScript and ESLint
results are merged, tagged with their server source, and bounded to 256 entries/64 KiB.
For servers advertising LSP pull diagnostics (including the pinned ESLint server), the node
requests diagnostics after opens, changes, and server refresh requests, then publishes the
same catalog events. Results for replaced buffers, closed documents, or revoked roots are
discarded. ESLint receives its settings and workspace folder from the selected worktree.
Other responses are bounded too. Each call can carry a `request_id`; `cancel` aborts that
installation's matching request. The typed `NodeClient.lsp` methods send cancellation for
an optional `AbortSignal`. Calls are online-only and are never automatically retried.

After an agent turn, the node refreshes open documents and files identified by edit tool
events, plus up to 64 changed source files reported by Git (including shell edits). A document
a client has unsaved changes in is analysed again with that text, never replaced by the file on
disk. Text equal to the file, when it is sent or once it is saved, is not unsaved; when a client
closes the file or disconnects, the unsaved text of another client or the file takes its place;
a deleted file is closed and its diagnostics are cleared. In plain
folders, shell edits to unopened files need a client open/query first. Diagnostics also appear
as `session.update` notices in chats bound to that root. The run-bound `lsp` tool offers
definition, hover, references, and diagnostics through the existing tool bridge. Pi consumes
that bridge today; the Codex and ACP transports currently do not expose node MCP tools.
Claude receives diagnostics notices but no extra LSP tool.

Verification uses a fake stdio server, fake installation transports, confined node RPCs,
and a real TypeScript server acceptance check in a disposable HOME. Tests do not launch
subscription-backed agents or use the network.
