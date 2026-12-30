import { z } from 'zod'

const id = z.string().min(1).max(128)
const nonempty = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'))
const integer = z.number().int().nonnegative()
const line = integer.min(1)
const version = z.string().regex(/^[a-f0-9]{64}$/)
function encodedBytes(text: string) {
  let size = 0
  for (const character of text) {
    const point = character.codePointAt(0)!
    size += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : character.length === 2 ? 4 : 3
  }
  return size
}
const editText = z.string().refine((text) => encodedBytes(text) <= 64 * 1024)
const chat = { chat_id: id }
const working = { ...chat, cwd: nonempty }
const mutation = { ...working, op_id: id, path: nonempty, dry_run: z.boolean().optional() }
const paging = { offset: line.optional(), limit: line.max(2000).optional() }
const runId = { ...chat, run_id: id }
const pageCursor = z.string().min(1).optional()

export const HostDescriptionSchema = z.strictObject({
  os: z.enum(['darwin', 'linux', 'win32']),
  shell: nonempty,
  home: nonempty,
})
export type HostDescription = z.infer<typeof HostDescriptionSchema>

export const HostMethodSchemas = {
  'host.v1.ls': z.strictObject({ ...working, path: nonempty.optional(), cursor: pageCursor }),
  'host.v1.read': z.strictObject({ ...working, path: nonempty, ...paging }),
  'host.v1.search': z.strictObject({
    ...working,
    query: nonempty,
    path: nonempty.optional(),
    glob: nonempty.optional(),
    case_sensitive: z.boolean().optional(),
    include_ignored: z.boolean().optional(),
    cursor: pageCursor,
  }),
  'host.v1.write': z.strictObject({
    ...mutation,
    text: z.string(),
    if_version: version.nullable().optional(),
  }),
  'host.v1.edit': z.strictObject({
    ...mutation,
    old_text: editText.refine((text) => text.length > 0),
    new_text: editText,
    if_version: version.optional(),
  }),
  'host.v1.run': z.strictObject({
    ...working,
    op_id: id,
    command: nonempty.refine((command) => command.length <= 32768),
    background: z.boolean().optional(),
    timeout_ms: integer.min(1).max(86400000).optional(),
  }),
  'host.v1.status': z.strictObject({
    ...runId,
    cursor: integer.optional(),
    wait_ms: integer.max(25000).optional(),
  }),
  'host.v1.cancel': z.strictObject(runId),
  'host.v1.result': z.strictObject({ ...chat, op_id: id }),
  'host.v1.preview': z.strictObject({
    ...chat,
    change_id: id,
    side: z.enum(['before', 'after', 'current']),
    ...paging,
  }),
  'host.v1.restore': z.strictObject({ ...chat, op_id: id, change_id: id }),
}
export type HostMethod = keyof typeof HostMethodSchemas
export type HostParams<M extends HostMethod> = z.input<(typeof HostMethodSchemas)[M]>
export const HOST_METHODS = Object.keys(HostMethodSchemas) as HostMethod[]

export const HostErrorCodeSchema = z.enum([
  'unauthorized',
  'invalid_request',
  'not_found',
  'bad_cwd',
  'permission_denied',
  'not_text',
  'too_large',
  'no_match',
  'multiple_matches',
  'changed',
  'expired',
  'conflict',
  'io_error',
])
const resolved = { cwd: nonempty, path: nonempty }
const change = {
  ...resolved,
  created: z.boolean(),
  diff: z.string().refine((diff) => encodedBytes(diff) <= 48 * 1024),
  diff_truncated: z.boolean(),
}
export const HostChangeSchema = z.strictObject({ ...change, change_id: id, version })
// A dry run identifies the exact input version to use in the conditional request.
export const HostDryRunSchema = z.strictObject({ ...change, version: version.nullable() })
export const HostRestoredSchema = z.strictObject({
  path: nonempty,
  change_id: id,
  version: version.nullable(),
})
export const HostRunSchema = z.strictObject({
  cwd: nonempty,
  run_id: id,
  state: z.enum(['running', 'exited', 'failed', 'cancelled', 'timed_out', 'outcome_unknown']),
  exit_code: integer.nullable(),
  signal: z.string().nullable(),
  reason: z.literal('authority_revoked').optional(),
  chunks: z.array(z.strictObject({ stream: z.enum(['stdout', 'stderr']), text: z.string() })),
  stdout: z.string(),
  stderr: z.string(),
  next: integer,
  truncated: z.boolean(),
})
const textPage = { text: z.string(), offset: line, next: line.optional() }
const changeResponse = z.union([HostChangeSchema, HostDryRunSchema])

export const HostResultSchemas = {
  'host.v1.ls': z.strictObject({
    ...resolved,
    entries: z
      .array(
        z.strictObject({
          name: nonempty,
          kind: z.enum(['file', 'dir', 'link', 'other']),
        })
      )
      .max(200),
    next: pageCursor,
  }),
  'host.v1.read': z.strictObject({ ...resolved, ...textPage, version }),
  'host.v1.search': z.strictObject({
    ...resolved,
    hits: z
      .array(
        z.strictObject({
          path: nonempty,
          line,
          text: z.string().max(1024),
          clipped: z.boolean(),
        })
      )
      .max(200),
    next: pageCursor,
    skipped: integer,
  }),
  'host.v1.write': changeResponse,
  'host.v1.edit': changeResponse,
  'host.v1.run': HostRunSchema,
  'host.v1.status': HostRunSchema,
  'host.v1.cancel': HostRunSchema,
  'host.v1.result': z.discriminatedUnion('state', [
    z.strictObject({ state: z.enum(['pending', 'unknown']) }),
    z.strictObject({
      state: z.literal('done'),
      value: z.union([HostChangeSchema, HostRunSchema, HostRestoredSchema]),
    }),
    z.strictObject({ state: z.literal('failed'), code: HostErrorCodeSchema, message: z.string() }),
  ]),
  'host.v1.preview': z.strictObject({
    path: nonempty,
    ...textPage,
    text: z.string().nullable(),
    can_restore: z.boolean(),
  }),
  'host.v1.restore': HostRestoredSchema,
} satisfies Record<HostMethod, z.ZodType>

export type HostResult<M extends HostMethod> = z.infer<(typeof HostResultSchemas)[M]>
export type HostChange = z.infer<typeof HostChangeSchema>
export type HostRun = z.infer<typeof HostRunSchema>

export function negotiatedHost(welcome: {
  methods: readonly string[]
  capabilities: Record<string, unknown>
}) {
  if (!HOST_METHODS.every((method) => welcome.methods.includes(method))) return undefined
  return HostDescriptionSchema.safeParse(welcome.capabilities.host_v1).data
}
