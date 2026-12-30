import type { JournalEvent } from '@abele/channel-protocol'
import { WireTimestampSchema } from '@abele/channel-protocol'
import { z } from 'zod'
import { NodeLogMethodSchemas } from './node-log.js'
import { ChatMethodSchemas } from './chat.js'
import { ObsidianToolsMethodSchemas } from './obsidian-tools.js'
import { QuestionnaireQuestionsSchema, QuestionnaireAnswersSchema } from './questionnaire.js'
import {
  ManagerMethodSchemas,
  CommandContextMethodSchemas,
  IntegrationContextMethodSchemas,
} from './manager.js'
import { LspMethodSchemas, LspDiagnosticsSchema } from './lsp.js'
import {
  DelegationMethodSchemas,
  DelegationCreateSchema,
  DELEGATION_MUTATIONS,
  DelegationSchema,
  DelegationMessageSchema,
  DelegationTerminalSchema,
} from './delegation.js'
export * from './delegation.js'
import {
  NodePathMethodSchemas,
  NODE_PATH_MUTATIONS,
  WorkspaceWatchInvalidationSchema,
  WorkspaceChangeBatchSchema,
  ExecutionTargetSchema,
  SessionTargetChangedSchema,
} from './node-path.js'
export * from './node-path.js'
import { ExpectedExecutionTargetSchema } from './turn.js'
import {
  LiveMethodSchemas,
  LIVE_MUTATIONS,
  LiveEventPayloads,
  SessionSettingsSchema,
  ToolPermissionsSchema,
  OwnerStopFields,
} from './live.js'
export * from './live.js'
import { SessionUpdateEventSchema } from './session-update.js'
export * from './session-update.js'
export * from './turn.js'
import {
  RepositoryMethodSchemas,
  RepositoryInvalidationSchema,
  RepositoryChangeBatchSchema,
} from './repository.js'
export * from './repository.js'
import { RepositoryGitMethodSchemas, REPOSITORY_GIT_MUTATIONS } from './repository-git.js'
export * from './repository-git.js'
import { FileMethodSchemas, WorkspaceInvalidationSchema } from './files.js'
export * from './files.js'
import { EventSchema } from '@abele/channel-protocol'
import {
  ProjectSchema,
  WorkspaceSchema,
  JobSchema,
  ResourceMethodSchemas,
  RESOURCE_MUTATIONS,
} from './resources.js'
export * from './resources.js'
export { RecordSchema, EventSchema, RequestSchema, ErrorSchema } from '@abele/channel-protocol'
const id = z.string().min(1).max(128)
export const AgentIdSchema = z
  .string()
  .max(16 * 1024 * 1024)
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
export const SeqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const FakeStepSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('echo') }).strict(),
  z.object({ kind: z.literal('chunk'), text: z.string().max(65536) }).strict(),
  z
    .object({
      kind: z.literal('permission'),
      ttl_ms: z.number().int().min(1).max(3600000).default(60000),
    })
    .strict(),
  z.object({ kind: z.literal('fail') }).strict(),
  z.object({ kind: z.literal('hang') }).strict(),
])
export type FakeStep = z.infer<typeof FakeStepSchema>
export const InputStateSchema = z.enum([
  'accepted',
  'queued',
  'dispatching',
  'delivered',
  'completed',
  'cancelled',
  'failed',
  'interrupted',
  'delivery_unknown',
])
export const PromptSchema = z
  .object({
    kind: z
      .enum(['permission', 'select', 'confirm', 'input', 'trust', 'questionnaire'])
      .default('permission'),
    questions: QuestionnaireQuestionsSchema.optional(),
    answers: QuestionnaireAnswersSchema.optional(),
    prompt_id: id,
    session_id: id,
    run_id: id,
    revision: z.literal(1),
    action_digest: z.string().length(64),
    expires_at: z.number().multipleOf(1),
    state: z.enum(['pending', 'resolved', 'expired', 'invalidated']),
    choice: z.enum(['allow', 'deny']).nullable(),
    installation_id: id.nullable(),
    delivered: z.boolean(),
    tool_use_id: id.optional(),
    native_session_id: z
      .string()
      .max(16 * 1024 * 1024)
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
      .optional(),
    tool_name: z.string().min(1).max(256).optional(),
    input: z.record(z.string().max(16 * 1024 * 1024), z.unknown()).optional(),
    title: z.string().max(4096).optional(),
    options: z.array(z.string().max(4096)).max(256).optional(),
    value: z.string().max(32768).nullable().optional(),
  })
  .strict()
export type Prompt = z.infer<typeof PromptSchema>
export const SessionSchema = z
  .object({
    ...OwnerStopFields,
    session_id: id,
    title: z.string().max(256),
    provider: z.enum(['fake', 'claude', 'pi', 'codex', 'acp']),
    native_session_id: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9_:-]+$/)
      .optional(),
    native_session_file: z.string().min(1).max(4096).optional(),
    /** The ACP agent a session of provider `acp` runs, by its configured name. */
    agent: AgentIdSchema.optional(),
    created_at: WireTimestampSchema,
    workspace_id: id.nullable().optional(),
    /** The owner's choices for a long-lived session; absent means the node's defaults. */
    settings: SessionSettingsSchema.optional(),
    tool_permissions: ToolPermissionsSchema.optional(),
  })
  .strict()
  .refine(
    (s) =>
      s.provider === 'codex' ||
      s.provider === 'acp' ||
      s.native_session_id === undefined ||
      z
        .string()
        .max(16 * 1024 * 1024)
        .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
        .safeParse(s.native_session_id).success,
    { message: 'Native ID must be a UUID for this provider', path: ['native_session_id'] }
  )
  .refine((s) => (s.provider === 'acp') === (s.agent !== undefined), {
    message: 'An ACP session names its agent, and only an ACP session does',
    path: ['agent'],
  })
export const SessionDeletedSchema = z.object({ session_id: id, deleted: z.literal(true) }).strict()
export const CapabilitySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('supported'),
    evidence: z.string().max(16 * 1024 * 1024),
    breakpoint_hit_condition: z.boolean().optional(),
    breakpoint_enabled: z.boolean().optional(),
  }),
  z.object({ status: z.literal('unsupported'), reason: z.string().max(16 * 1024 * 1024) }),
  z.object({ status: z.literal('unverified'), reason: z.string().max(16 * 1024 * 1024) }),
])
export const ErrorCodeSchema = z.enum([
  'unauthorized',
  'not_found',
  'invalid_params',
  'unsupported_method',
  'operation_id_required',
  'idempotency_mismatch',
  'stale_revision',
  'owner_restart_required',
  'prompt_expired',
  'resource_busy',
  'resync_required',
  'storage_unavailable',
  'record_too_large',
  'slow_consumer',
  'git_required',
  'invalid_ref',
  'repository_unavailable',
  'unmanaged_workspace',
  'workspace_dirty',
  'git_failed',
  'git_timeout',
  'output_limit',
  'unsupported_name',
  'unsafe_path',
  'unsupported_file_metadata', // Kept for historical receipts, no longer a write policy.
  'file_not_writable',
  'file_too_large',
  'recovery_expired',
  'recovery_migration_required',
  'invalid_anchor',
  'workspace_required',
  'project_untrusted',
  'provider_unavailable',
])
export const TokenCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create'),
      value: z.string().min(1).max(128).default('installation'),
    })
    .strict(),
  z.object({ action: z.literal('list'), value: z.undefined().optional() }).strict(),
  z.object({ action: z.literal('revoke'), value: id }).strict(),
])
const EventPayloads = {
  'lsp.diagnostics': LspDiagnosticsSchema,
  'repository.invalidated': RepositoryInvalidationSchema,
  'repository.changed': RepositoryChangeBatchSchema,
  'workspace.invalidated': WorkspaceWatchInvalidationSchema,
  'workspace.files_changed': WorkspaceChangeBatchSchema,
  'stream.redacted': z.object({ refresh_required: z.literal(true) }).strict(),
  'delegation.created': DelegationSchema,
  'delegation.progress': DelegationMessageSchema,
  'delegation.question': DelegationMessageSchema,
  'delegation.result': DelegationMessageSchema,
  'delegation.terminal': DelegationTerminalSchema,
  'project.registered': ProjectSchema,
  'project.claude_permissions.changed': ProjectSchema,
  'project.codex_permissions.changed': ProjectSchema,
  'project.removed': z.object({ project_id: id }).strict(),
  'workspace.changed': z.union([WorkspaceSchema, WorkspaceInvalidationSchema]),
  'job.changed': JobSchema,
  'session.worktree.changed': SessionTargetChangedSchema,
  'session.updated': SessionSchema,
  'session.deleted': SessionDeletedSchema,
  'session.created': SessionSchema,
  'prompt.opened': PromptSchema,
  'prompt.resolved': PromptSchema,
  'prompt.expired': PromptSchema,
  'prompt.invalidated': PromptSchema,
  ...LiveEventPayloads,
  'session.update': SessionUpdateEventSchema,
  'content.delta': z
    .object({
      run_id: id,
      text: z
        .string()
        .max(16 * 1024 * 1024)
        .optional(),
      artifact_id: id.optional(),
      size: SeqSchema.optional(),
    })
    .strict()
    .refine((p) => Object.hasOwn(p, 'text') !== Object.hasOwn(p, 'artifact_id')),
} as const
/** Unknown optional events are retained; known permission/content semantics are validated. */
export const NodeEventSchema = EventSchema.superRefine(
  (event: JournalEvent, ctx: z.RefinementCtx) => {
    if (!Object.hasOwn(EventPayloads, event.type)) return
    const result = EventPayloads[event.type as keyof typeof EventPayloads].safeParse(event.data)
    if (!result.success)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid known event payload' })
  }
)
const session = { session_id: id }
export const MethodSchemas = {
  ...NodeLogMethodSchemas,
  ...ObsidianToolsMethodSchemas,
  ...ManagerMethodSchemas,
  ...CommandContextMethodSchemas,
  ...IntegrationContextMethodSchemas,
  ...LspMethodSchemas,
  ...DelegationMethodSchemas,
  'delegation.create': DelegationCreateSchema.extend({
    script: z
      .array(FakeStepSchema)
      .min(1)
      .max(32)
      .default([{ kind: 'echo' }]),
  }),
  ...NodePathMethodSchemas,
  ...ResourceMethodSchemas,
  ...RepositoryMethodSchemas,
  ...RepositoryGitMethodSchemas,
  ...FileMethodSchemas,
  ...LiveMethodSchemas,
  ...ChatMethodSchemas,
  'session.detach': z.object(session).strict(),
  'node.describe': z.object({}).strict(),
  'node.disconnect': z.object({}).strict(),
  'session.list': z
    .object({ after_id: id.optional(), limit: z.number().int().min(1).max(256).default(256) })
    .strict(),
  'session.create': z
    .object({
      title: z.string().max(256).default('Fake session'),
      provider: z.enum(['fake', 'claude', 'pi', 'codex', 'acp']).default('fake'),
      workspace_id: id.optional(),
      target: ExecutionTargetSchema.optional(),
      settings: SessionSettingsSchema.optional(),
      agent: AgentIdSchema.optional(),
    })
    .strict()
    .refine((p) => !(p.workspace_id && p.target))
    .refine((p) => (p.provider === 'acp') === (p.agent !== undefined)),
  'session.get': z.object(session).strict(),
  /** The agent's "/" commands, as its latest `available_commands_update` listed them. */
  'session.commands': z.object(session).strict(),
  'session.rename': z.object({ ...session, title: z.string().max(256) }).strict(),
  'session.delete': z.object(session).strict(),
  'session.send': z
    .object({
      ...session,
      text: z.string().min(1).max(32768),
      // Display-only provenance supplied by a client, never an authority identity.
      sender: z
        .object({ id: z.string().min(1).max(256), title: z.string().max(256) })
        .strict()
        .optional(),
      observed_seq: SeqSchema,
      expected_target: ExpectedExecutionTargetSchema.optional(),
      script: z
        .array(FakeStepSchema)
        .min(1)
        .max(32)
        .default([{ kind: 'echo' }]),
    })
    .strict(),
  'session.interrupt': z.object({ ...session, run_id: id }).strict(),
  // Owner UI only: never expose this operation through a model/controller tool adapter.
  'session.owner_restart': z
    .object({
      ...session,
      stop_generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      text: z.string().min(1).max(32768),
      observed_seq: SeqSchema,
      expected_target: ExpectedExecutionTargetSchema.optional(),
    })
    .strict(),
  'input.cancel': z.object({ ...session, input_id: id }).strict(),
  'prompt.list': z
    .object({
      ...session,
      after_id: id.optional(),
      limit: z.number().int().min(1).max(256).default(256),
      state: z.enum(['pending', 'resolved', 'expired', 'invalidated']).optional(),
    })
    .strict(),
  'prompt.answer': z
    .object({
      ...session,
      prompt_id: id,
      run_id: id,
      revision: z.literal(1),
      action_digest: z.string().length(64),
      choice: z.enum(['allow', 'deny']),
      value: z.string().max(32768).optional(),
      answers: QuestionnaireAnswersSchema.optional(),
    })
    .strict(),
  'stream.read': z
    .object({
      stream_id: id,
      after_seq: SeqSchema,
      limit: z.number().int().min(1).max(256).default(256),
    })
    .strict(),
  /** Where a stream ends now: a client opening a long session starts near it. */
  'stream.head': z.object({ stream_id: id }).strict(),
  'stream.subscribe': z.object({ stream_id: id, after_seq: SeqSchema }).strict(),
  'stream.ack': z.object({ stream_id: id, seq: SeqSchema }).strict(),
  'stream.unsubscribe': z.object({ stream_id: id }).strict(),
  'artifact.read': z
    .object({
      ...session,
      artifact_id: id,
      offset: SeqSchema,
      length: z
        .number()
        .int()
        .min(1)
        .max(128 * 1024)
        .default(128 * 1024),
    })
    .strict(),
} as const
export type SessionSendRequest = z.input<(typeof MethodSchemas)['session.send']>
export type SessionOwnerRestartRequest = z.input<(typeof MethodSchemas)['session.owner_restart']>
export type DelegationCreateRequest = z.input<(typeof MethodSchemas)['delegation.create']>
export type Method = keyof typeof MethodSchemas
export const MUTATIONS = new Set<Method>([
  'integration.context.v1.create',
  'integration.context.v1.prepare',
  'integration.context.v1.execute',
  'integration.context.v1.cancel',
  'command.context.v1.create',
  'command.context.v1.prepare',
  'command.context.v1.execute',
  'command.context.v1.cancel',
  'command.v1.run',
  'command.v1.cancel',
  'git.v1.integrate',
  'chat.restore',
  ...DELEGATION_MUTATIONS,
  ...RESOURCE_MUTATIONS,
  ...NODE_PATH_MUTATIONS,
  ...REPOSITORY_GIT_MUTATIONS,
  ...LIVE_MUTATIONS,
  'project.repository_settings',
  'review.submit',
  'workspace.write',
  'workspace.restore',
  'repository.v1.editing',
  'repository.v1.write',
  'repository.v1.restore',
  'session.detach',
  'session.create',
  'session.rename',
  'session.delete',
  'session.send',
  'session.interrupt',
  'session.owner_restart',
  'input.cancel',
  'prompt.answer',
])
export const FAKE_CAPABILITIES = {
  provider: 'fake',
  provider_version: '1',
  capabilities: {
    execution: { status: 'unsupported', reason: 'Non-executing fixture' },
    projects: { status: 'supported', evidence: 'registered-projects-v1' },
    workspaces: { status: 'supported', evidence: 'durable-git-worktrees-v1' },
    workspace_preview: { status: 'supported', evidence: 'bounded-read-only-head-diff-v1' },
    streaming: { status: 'supported', evidence: 'deterministic-fake-v1' },
    prompts: { status: 'supported', evidence: 'durable-prompt-v1' },
    steering: { status: 'unsupported', reason: 'Serialized queue only' },
  },
}
export function validateParams(method: string, params: unknown): unknown {
  if (!Object.hasOwn(MethodSchemas, method)) throw new Error('unsupported_method')
  return MethodSchemas[method as Method].parse(params)
}
