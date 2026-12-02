# Long-running node resource investigation (2026-12-02)

Run on the owner machine while slow, then again after normal use:

```sh
abele-node doctor --resources --json
```

This reads the **running daemon**, through its existing private owner control socket;
it does not launch a provider or perform provider preflight. It reports RSS/heap,
active libuv resource types, process inventory with RSS in bytes (LSP language,
recorded active provider, or other), repository cache counts/bytes, LSP starts,
timeouts, diagnostic cooldown and SQLite/WAL file sizes. Descendants inherit known
process kinds. Recorded provider processes can be reparented across daemon restarts.
If the host denies `ps`, `error: process_inventory_unavailable` makes the missing
inventory explicit. Inventory is observational; recorded PIDs are not kill authority.
It requires the updated daemon to be running. `starts` includes first launches;
timeouts/counters reset when their owning connection/daemon is replaced.

## Confirmed causes and regressions

- `packages/provider-claude/src/live.ts:203` creates one mapper for the live chat.
  `packages/provider-claude/src/stream.ts:40-50` retained message IDs and full block
  snapshots indefinitely, including text, thinking and tool results. The result
  branch now releases reconciliation state at the completed turn boundary. Emitted
  journal events/history remain intact. `tests/claude-mapper-resources.test.ts`
  failed before the fix with 1,000 retained snapshots instead of zero.
- `packages/node-core/src/lsp/node.ts`, `refreshAfterEdit`: unavailable sessions or
  roots threw before deletion of the edited-path set. The map accumulated distinct
  session IDs indefinitely. Refresh now takes/deletes its input before any failing
  operation; edits arriving during refresh remain for the next refresh. Shutdown
  also clears root/edit metadata. `tests/lsp-resources.test.ts` failed before the
  fix with 1,000 retained edit sessions instead of zero.
- `packages/node-core/src/lsp/service.ts:289-347` coalesces diagnostic pulls per
  document, but a refresh during a pending pull schedules another pull immediately
  after timeout. Repeated edits/refresh requests maintain that workload and log
  traffic. A timeout now applies a 60-second cooldown to diagnostic pulls for that
  server/root; subsequent activity can retry after it expires. Ordinary LSP queries
  stay available. The regression drove 101 pulls before the fix and one during
  cooldown afterward, and verifies retry after expiry. This is retry pressure,
  not evidence of leaked server processes. In-flight requests can still finish or
  time out during cooldown (at most the transport's existing 64 pending requests).

## Repeatable soak and measured results

Repository monitor retirement also retained `watchProbes` entries: `dropMonitor`
reset two fields but never removed the entry or its `recent` Set. It now deletes
the entry. The resource regression drove 1,000 distinct retired monitor IDs and
observed 1,000 retained probes before the fix, zero afterward. This changes monitor
cleanup only, outside the direct tree listing area assigned to another worker.

```sh
mkdir -p .scratch
node --expose-gc --import tsx scripts/soak-resources.ts
```

Five batches each drive 1,000 completed recorded chat turns, 1,000 failed-root edit
refreshes and 100 document open/close cycles using a fake TypeScript LSP executable.
Every sample forces GC, records memory, retained map sizes, active libuv resources,
LSP process starts/PIDs and pending requests. `finally` stops both services and
removes the fixture. No real Claude is invoked.

Baseline used the HEAD versions of mapper and NodeLsp copied into ignored scratch
modules, with imports redirected to the worktree. The same driver and LSP lifecycle
ran on both versions. Decimal MB, single local run, not a production-hour profile:

| Sample      | Baseline heap MB | Fixed heap MB | Baseline retained messages / edit sessions | Fixed retained |
| ----------- | ---------------: | ------------: | -----------------------------------------: | -------------: |
| Before      |            17.91 |         17.96 |                                      0 / 0 |          0 / 0 |
| 1,000 turns |            29.08 |         18.38 |                              1,000 / 1,000 |          0 / 0 |
| 2,000 turns |            39.87 |         18.42 |                              2,000 / 2,000 |          0 / 0 |
| 3,000 turns |            50.69 |         18.44 |                              3,000 / 3,000 |          0 / 0 |
| 4,000 turns |            61.38 |         18.45 |                              4,000 / 4,000 |          0 / 0 |
| 5,000 turns |            72.31 |         18.46 |                              5,000 / 5,000 |          0 / 0 |

RSS before/after five batches: baseline 102.96 → 179.75 MB; fixed 103.69 →
136.10 MB (V8 need not return its reserved heap to the OS). Both runs reused one
fake LSP child across 500 open/closes, with zero retained documents and pending
requests at batch boundaries. Pipe/ProcessWrap counts stayed constant after warmup;
after stop no ProcessWrap or child pipe resources remained. Different stdout
capture modes account for one versus two remaining parent output pipes.

The transport regression uses a real fake process ignoring `wait`: after its
15-second deadline pending=0, timeouts=1, same PID, and `echo` succeeds. This
confirms timeout cleanup without a respawn. The diagnostic cooldown regression
uses an injected rejecting connection to avoid repeated 15-second waits.

```sh
node --expose-gc --import tsx scripts/soak-repository-resources.ts
```

The repository driver creates a temporary Git repository and does 150
observe/tree/watch/unwatch/monitor-release cycles with fake watcher leases. Three
50-cycle batches retained 50, 100, then 127 observations: the existing lease ceiling
works. All batch boundaries had zero monitors, snapshots, subscriptions, watch
probes, workers, queued readers and live fake watcher leases. Heap was 27.93 MB
before and 30.39 MB after; RSS 134.37 → 137.45 MB. Active resources stayed at one
output pipe and one transient ProcessWrap, without growth. Shutdown released all
watcher leases; 127 bounded observation leases remain reachable while the stopped
core object is held by the script. The driver exits normally and removes its
temporary repository/state. This measures logical ownership, not native FSEvents.

## Other ownership paths inspected and limits

- `repository.ts:1002` prunes observation/cursor/comparison leases (10-minute TTL,
  fewer than 128 per map, 8 MiB each); `pruneIndexes` charges shared snapshots
  against 32 MiB. `dropMonitor` closes its monitor and drops snapshots/watch probes.
  `object-cache.ts` is already LRU-bounded at 16 MiB / 512 entries / 1 MiB per item.
  `directTreeStamps` and `directTreeParents` are WeakMaps, not strong key owners.
  No direct tree listing or startup target reconciliation behavior was edited.
- `repository.ts`, `unwatch`, clears interval/debounce timers and closes leases;
  expiry and installation release call it. `watch-service.ts:87-95` retires idle
  entries, child close deletes the child registry entry, and `stop` clears timers.
  These inspections do not replace a native FSEvents soak on the owner's Mac.
- `lsp/connection.ts`, `request`, caps pending at 64; timeout removes its entry,
  clears its timer/abort listener and sends cancellation. `fail` drains all pending
  entries. `stop` terminates the process group and awaits close, with kill fallback.
  `lsp/service.ts` caps slots at 16, documents at 64 per slot, and failure roots at 128. Crash recovery kills/reaps before replacement and permits one automatic
  restart per crash sequence. The idle and memory-check timers are cleared by remove.
- `provider-claude/src/session-host.ts` has a 32 MiB configurable buffer with
  pause/resume backpressure; the stream decoder bounds individual records to 1 MiB.
  This run measured mapper retention, not every provider's external process heap.
- SQLite uses WAL and the SQLite default automatic checkpoint threshold. Persistent
  journal growth is expected history, unlike in-memory mapper duplication. A large
  WAL could indicate a long reader or checkpoint failure; no such failure was
  reproduced. The diagnostic reports DB/WAL bytes without running a blocking checkpoint.
- Small metadata maps (`NodeCore.unwatched`, `LiveSessions.failures`, NodeLsp roots)
  deserve a separate lifecycle audit for sessions/roots churn. This run does not
  establish their retained payload as the owner's slowdown. They were not given
  arbitrary eviction policies that might alter idle/retry/trust behavior.

## Validation and handoff limits

All four new regression guarantees were observed failing before fixes. Focused
LSP lifecycle, disconnect, pull, mapper/update mapping and diagnostic tests passed
(31 tests across eight files); build and project/tests typecheck passed. No ESLint
configuration or dependency exists in this checkout; changed files use Prettier.
The broader process-based Claude messaging test run did not complete and was
interrupted; it is not claimed as passing. Both existing native
`repository-quiet-watch` tests timed out (30s and 20s); their guarantees and deadlines
were left unchanged. This failure is unresolved and needs manager verification on
the native host. No production provider was started.
`ps` is denied by this sandbox, so real child RSS classification and native macOS
watcher churn remain owner/manager verification. There was no hours-long soak
or real Obsidian interaction. Task note belongs to the
manager and was not edited. No questions or changes needed from other workers;
repository edits add a read-only counter method and delete retired monitor probes.
