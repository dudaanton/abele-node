import { SESSION_UPDATE_VERSION } from '@abele/node-protocol'
import type { NodeCore } from './index.js'

/** What this node can do, as `node.describe` and the channel welcome announce it. */
export function nodeCapabilities(core: NodeCore) {
  const claude = core.claude.capabilities()
  const host_v1 = core.host.runs.shell.description
  return {
    ...core.provider.capabilities(),
    provider: 'node',
    ...(host_v1 ? { host_v1 } : {}),
    provider_version: '5',
    providers: [
      core.provider.capabilities(),
      claude,
      core.claude.capabilities('pi'),
      core.claude.capabilities('acp'),
      core.claude.capabilities('codex'),
    ],
    capabilities: {
      'execution.policy.v1': {
        status: 'supported' as const,
        evidence:
          'Call execution.policy.v1.enable with {} on each channel connection to receive extended project/session/delegation policy fields.',
      },
      'tool.permissions.v1': {
        status: 'supported' as const,
        evidence: 'persisted-session-delegation-mode-and-per-action-approval',
      },
      'session.owner-stop.v1': {
        status: 'supported' as const,
        evidence:
          'session.owner-stop.v1.enable; durable-session-fence; generation-matched-session.owner_restart; owner-UI-only',
      },
      'codex.developer-environment.v1': {
        status: 'supported' as const,
        evidence: 'node-npm-worktree-git-external-caches-project-network-opt-in',
      },
      'obsidian.tools.v1': {
        status: 'supported' as const,
        evidence: 'durable-invocation-single-executor-claim-v1',
      },
      'obsidian.tools.questions.v1': {
        status: 'supported' as const,
        evidence: 'invocation-bound-durable-questionnaire-v1',
      },
      'obsidian.tools.delegate-host.v1': {
        status: 'supported' as const,
        evidence: 'root-budget-depth-branch-claim-and-history-v1',
      },
      device_disconnect: {
        status: 'supported' as const,
        evidence: 'authenticated-self-revocation',
      },
      pi_dependency_diagnostics: {
        status: 'supported' as const,
        evidence: 'explicit-startup-dependency-warning-once-per-session',
      },
      ...core.provider.capabilities().capabilities,
      ...core.debugger.capabilities(),
      ...(core.debugger.enabled
        ? {
            'debugger.access.v1': {
              status: 'supported' as const,
              evidence: 'debugger-access-request-v1; owner-decide; issuer-list-revoke-delete',
            },
          }
        : {}),
      ...core.trace.capabilities(),
      ...core.http.capabilities(),
      command_run_v1: {
        status: 'supported',
        evidence:
          'command.v1.run/status/cancel; exact-durable-owner-prompt; trusted-target; bounded-streaming-output',
      },
      command_context_v1: {
        status: 'supported',
        evidence:
          'command.context.v1.create/prepare/execute/status/cancel; provider-independent; parent-bound; ask-or-bypass',
      },
      node_log_v1: {
        status: 'supported',
        evidence: 'node.log.v1.tail; owner-only; bounded; redacted; fixed-state-log-files',
      },
      integration_context_v1: {
        status: 'supported',
        evidence:
          'integration.context.v1.create/prepare/execute/status/cancel; parent-bound; exact-approval; ask-or-node-opted-bypass',
      },
      git_integrate_v1: {
        status: 'supported',
        evidence:
          'git.v1.integrate; exact-durable-owner-prompt; expected-heads; ff-only; optional-conflict-aborting-rebase',
      },
      expected_target: {
        status: 'supported',
        evidence: 'atomic-target-admission: session.send; delegation.send; review.submit',
      },
      delegation_without_grant: {
        status: 'supported',
        evidence: 'installation-authority; parent_id-required; retained-controller-binding',
      },
      'session.rename': {
        status: 'supported',
        evidence: 'journaled-display-title; operation-receipts',
      },
      'session.delete': {
        status: 'supported',
        evidence: 'idle-only-catalog-removal; retained-journal; operation-receipts',
      },
      lsp_v1: {
        status: 'supported',
        evidence: 'lsp.v1; confined-stdio; definition; merged-diagnostics; private-installs',
      },
      session_updates: {
        status: 'supported',
        evidence: `session-update-v${SESSION_UPDATE_VERSION}; session.commands`,
      },
      session_letters_v1: {
        status: 'supported',
        evidence: 'session.send sender; isolated letter turns; input.reply',
      },
      long_lived_sessions: core.claude.adapterFor('claude')?.liveAvailable
        ? {
            status: 'supported',
            evidence:
              'session.configure; session.compact; session.stop; session.state; turn.*; session.process',
          }
        : { status: 'unsupported', reason: 'Claude CLI without streamed input, or turned off' },
      session_survives_restart: core.claude.adapterFor('claude')?.liveAvailable
        ? {
            status: 'supported',
            evidence: 'detached session host; adoption on start; session.process reattached',
          }
        : { status: 'unsupported', reason: 'Claude CLI without streamed input, or turned off' },
      session_messages: core.claude.adapterFor('claude')?.liveAvailable
        ? {
            status: 'supported',
            evidence:
              'agent tools node_sessions, node_session_send; input.accepted from_session; session.message.sent; settings.messaging',
          }
        : { status: 'unsupported', reason: 'Claude CLI without streamed input, or turned off' },
      repository_changes_v1: {
        status: 'supported',
        evidence:
          'repository.v1.watch changes cursor; repository.changed numbered tree and git batches; explicit incomplete',
      },
      repository_watch_renewal_v1: {
        status: 'supported',
        evidence: 'repository.v1.watch subscription_id; independent leases; exact owned renewal',
      },
      workspace_changes_v1: {
        status: 'supported',
        evidence:
          'workspace.watch changes cursor; workspace.files_changed numbered plain folder batches; explicit incomplete',
      },
      node_path_v2: {
        empty_directories: true,
        status: 'supported',
        evidence:
          'exact-folders; owner-picker; durable-init; observed-status; divergence; watch-selection',
      },
      node_path_worktrees: {
        status: 'supported',
        evidence: 'named-branch-create; owner-selection; preconditioned-nonforce-external-delete',
      },
      node_file_snippet_v1: {
        status: 'supported',
        evidence: 'bounded-snippets; expected-content; write-journal; replay; recovery',
      },
      node_path_file_operations: {
        status: 'supported',
        evidence:
          'regular-files-and-confirmed-bounded-directory-trees; plain-root-workspaces-only; git-targets-repository-only; recovery; unknown-outcomes',
      },
      node_path_execution: {
        status: 'supported',
        evidence:
          'identity-bound-owner-grants; root-plain-external-cwd; exclusive-execution-time-leases',
      },
      node_path_switching: {
        status: 'supported',
        evidence:
          'expected-target-owner-switch; run-bound-pending-switch; confirmed-cleanup-boundary; unbound-native-sessions-only',
      },
      node_path_native_switching: {
        status: 'unsupported',
        reason: 'Provider-native continuation across targets requires explicit rebinding',
      },
      repository_read_v1: {
        status: 'supported',
        evidence: 'repository.v1; opaque-worktrees; frozen-objects; bounded-worker-search',
      },
      repository_exact_file_v1: {
        status: 'supported',
        evidence: 'repository.v1.current; repository.v1.worktree.get; lazy catalogue dirty state',
      },
      repository_editing_v1: {
        status: 'supported',
        evidence: 'durable-file-mutations; identity-bound-external-owner-approval',
      },
      repository_git_write_v1: {
        status: 'supported',
        evidence:
          'repository.v1.git stage/unstage/discard/commit/update(rebase)/continue/abort/push(force-with-lease)/fetch/create_branch/info; editing-permission; durable-receipts; unknown-outcomes',
      },
      repository_git_observed_v1: {
        status: 'supported',
        evidence: 'repository.v1.git unstage/commit accept expected_observation_id',
      },
      repository_notifications_v1: {
        status: 'supported',
        evidence: 'leased-watchers-and-reconciliation-v1',
      },
      workspace_files: { status: 'supported', evidence: 'bounded-no-follow-files-v1' },
      workspace_editing: { status: 'supported', evidence: 'preconditioned-in-place-writes-v2' },
      immutable_diffs: { status: 'supported', evidence: 'persisted-patch-snapshots-v1' },
      review_batches: { status: 'supported', evidence: 'validated-idempotent-input-v1' },
      delegation: { status: 'supported', evidence: 'durable-granted-mailbox-v1' },
      worker_reporting: {
        status: 'supported',
        evidence: 'structured-final-message-adapter-v1; provider embedding report tool',
      },
      execution:
        core.claude.available || core.claude.isAvailable('pi')
          ? {
              status: 'supported',
              evidence: 'shared-supervised-providers-v1; inspect per-provider compatibility gates',
            }
          : core.provider.capabilities().capabilities.execution,
    },
  }
}
