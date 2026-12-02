# Editor-driven agent workload soak

In this setup the agents run inside the editor, not on the node. The node only
executes their commands, serves repository views across many linked worktrees and
answers editor diagnostics. The soak drives exactly those paths with temporary
repositories and fake executable children. It does not start a provider CLI.

## Reproduce

```sh
mkdir -p .scratch
node --expose-gc --import tsx scripts/soak-owner-workload.ts
```

The driver creates three Git repositories with four linked worktrees each (15
targets). Each round changes one file per worktree, requests observation, tree,
status, comparison and patch, then opens and closes a repository subscription. It
executes short, output-heavy, timed-out and cancelled commands over successive
rounds. A fake ESLint server delays pull diagnostics beyond the real 15-second LSP
request deadline. The default eight rounds exercise 120 worktree updates and view
cycles; the additional 24 commands exercise each command outcome six more times.
`ABELE_SOAK_ROUNDS` and `ABELE_SOAK_COMMANDS` change repetition counts. Samples
include forced-GC heap, RSS, cumulative CPU time, active libuv resources, native
watcher process/entry/lease counts, repository cache/monitor counts, command child
counts and outcomes, LSP process/timeout counts, and SQLite/WAL bytes. The script
stops services, reaps children, and removes its temporary state in `finally`.

## Confirmed repeated work

`RepositoryService.monitor` retained only eight worktree monitors. Cycling through
more worktrees evicted and recreated monitors on each pass. Each recreation opens
native watches and refreshes Git/index state. A red-first integration test with 12
linked worktrees observed 35 watcher opens on the first pass and **70** after the
second; the second pass should reuse the same monitors. The bounded monitor window
is now 32; the same regression keeps opens at 35, with 12 monitors and zero
evictions after two passes. The existing snapshot/index budgets still apply.

Native FSEvents reported `EMFILE` in this sandbox. The unrecovered eight-round run
kept 39–45 failed entries at round boundaries and attempted 378 opens; each
worktree pass retried failed watches. Failed monitor and subscription handles now
close on error. The watcher service retires failed entries immediately and pauses
new native opens for 60 seconds after `EMFILE` or `ENOSPC`. Repository reconciliation
continues during the pause. Monitors retry missing watches after the pause, even
when no panel request arrives, and return to event hints once every watch is ready.
A fake native watcher regression failed before these
changes and passes after them.

`doctor --resources` now reports `repository.monitor_starts` and
`monitor_evictions`, watcher `opens`, `closes`, `events`, ready/idle/failed entries,
native error count/kind and remaining backoff time,
active command PIDs and completion/timeout/cancel/output-byte totals, and cumulative
daemon CPU microseconds. Its process inventory labels command descendants so their
RSS can be checked on the host that runs the node. It omits its own transient `ps` process.

## Measurements

The eight-round baseline used the original eight-monitor limit. It took 431.7 s
wall time (426.5 s after fixture setup), with round times 48.8, 57.8, 40.8, 46.6,
59.7, 76.8, 44.0, and 51.8 s. Cumulative daemon CPU rose from 2.57 to 64.68 s
across that interval (user + system). Forced-GC heap was 28.31 MB before, 30.73 MB
after eight rounds. RSS was 144.42 → 127.16 MB. This run did not show a daemon
heap/RSS leak. At each round boundary command children were zero; two runs timed
out and two were cancelled. One ESLint server PID was reused throughout, with four
diagnostic timeouts and zero pending requests after they settled. Native watcher
entries varied between 35 and 55 while only eight repository monitors stayed
retained; no subscriptions remained at round boundaries. There were three
`stale_revision` retries, all during initial watcher startup. After shutdown,
watcher entries/leases and LSP servers were zero.

At round five the live SQLite database was 896 KiB and its WAL was 4708 KiB;
this is consistent with the normal automatic checkpoint size, not evidence of
unbounded WAL growth. Observation and comparison leases reached 123 and 120 by
round eight, below their existing 128-entry ceilings.

The 32-monitor run, before watcher recovery, kept all 15 monitors across 120
worktree view cycles. It still attempted 378 native watcher opens, with 39 failed
entries after eight rounds. Forced-GC heap was 27.1 → 29.0 MB and RSS 143.1 →
115.4 MB. It completed 32 commands: eight timeouts, eight cancellations, and 16
normal/output-heavy runs. Its one fake ESLint child handled four diagnostic
timeouts without being respawned; pending requests settled. At shutdown all watch
entries and LSP servers were gone.

After watcher recovery, a four-round run exercised 60 worktree view cycles and
28 commands, including seven timeouts and seven cancellations. Compared with
the unrecovered run at round four, watcher opens fell from 210 to 11 and failed
entries from 45 to zero; all 15 monitors remained cached. The service observed
eight native errors and remained in backoff at the final round. Forced-GC heap
was 27.2 → 28.4 MB; RSS 153.1 → 124.5 MB. At shutdown watch entries/leases,
command children, LSP servers, and pending diagnostics were zero. There was no
growing heap, RSS, libuv handle set, command child count, or SQLite WAL in these
runs. Native failures force conservative repository validation, so response time
stayed roughly 50–64 seconds per 15-target round; sandbox load and concurrent
tests make latency comparisons unreliable.

Where `ps` is unavailable (as in the sandbox used for these runs), child RSS has
to be read on the host itself; daemon RSS and child PIDs are still recorded. The daemon doctor reports
the same metrics with one command: `abele-node doctor --resources`.

## Validation and limits

The focused many-worktree test failed before the monitor change and passes after.
Native FSEvents operates inside the watcher subprocess on this Mac;
the test fixture uses fake watchers to make monitor churn deterministic. The soak
uses the native watcher process and records its live PID. An hours-long profile
under a real editor workload is still needed to confirm the long-run picture.
