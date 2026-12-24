import { expect, it } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { CodexApprovalBridge } from '../packages/provider-codex/src/approval.js'
import { CodexEventMapper } from '../packages/provider-codex/src/mapper.js'

function setup(answer: any = { choice: 'allow', delivered: () => true }) {
  const workspace = mkdtempSync(resolve('.scratch/codex-approval-')),
    asks: any[] = []
  const mapper = new CodexEventMapper('run', () => {})
  mapper.bind('thread')
  mapper.accepted('turn')
  mapper.notification({
    method: 'item/started',
    params: {
      threadId: 'thread',
      turnId: 'turn',
      item: {
        id: 'item',
        type: 'commandExecution',
        command: 'printf harmless',
        cwd: workspace,
        status: 'inProgress',
      },
    },
  })
  const bridge = new CodexApprovalBridge({
    generation: 'generation',
    workspace,
    mapper,
    ask: async (action) => {
      asks.push(action)
      return typeof answer === 'function' ? answer(action) : answer
    },
    cancel: async () => {},
  })
  const request = (id: number, extra: any = {}) => ({
    id,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'item',
      kind: 'command',
      environmentId: null,
      command: 'printf harmless',
      cwd: workspace,
      ...extra,
    },
  })
  return {
    workspace,
    asks,
    mapper,
    bridge,
    request,
    close: () => rmSync(workspace, { recursive: true, force: true }),
  }
}
it.each(['file', '../outside', '.git/config', 'link/file'])(
  'keeps patch confinement for %s even when every valid request would be bypass-approved',
  async (path) => {
    const s = setup({ choice: 'allow', delivered: () => true })
    const external = mkdtempSync(resolve('.scratch/codex-outside-'))
    try {
      if (path === 'link/file') symlinkSync(external, join(s.workspace, 'link'))
      s.mapper.notification({
        method: 'item/started',
        params: {
          threadId: 'thread',
          turnId: 'turn',
          item: {
            id: 'patch',
            type: 'fileChange',
            status: 'inProgress',
            changes: [{ path, kind: { type: 'add' }, diff: '+edited' }],
          },
        },
      })
      const answer = await s.bridge.handle(
        {
          id: 5,
          method: 'item/fileChange/requestApproval',
          params: {
            threadId: 'thread',
            turnId: 'turn',
            itemId: 'patch',
          },
        },
        new AbortController().signal
      )
      expect(answer).toEqual({ decision: path === 'file' ? 'accept' : 'decline' })
      expect(s.asks).toHaveLength(path === 'file' ? 1 : 0)
    } finally {
      s.close()
      rmSync(external, { recursive: true, force: true })
    }
  }
)
it('dispatches only consumed single-action decisions, with generation and exact request evidence', async () => {
  let consumed = 0
  const s = setup({
    choice: 'allow',
    delivered: () => {
      consumed++
      return true
    },
  })
  try {
    expect(await s.bridge.handle(s.request(1), new AbortController().signal)).toEqual({
      decision: 'accept',
    })
    expect(consumed).toBe(1)
    expect(s.asks[0].input).toMatchObject({
      generation: 'generation',
      request_id: 1,
      thread_id: 'thread',
      turn_id: 'turn',
      item_id: 'item',
    })
    expect(await s.bridge.handle(s.request(1), new AbortController().signal)).toEqual({
      decision: 'decline',
    })
    expect(consumed).toBe(1)
    expect(await s.bridge.handle(s.request(2), new AbortController().signal)).toEqual({
      decision: 'accept',
    })
    expect(s.asks).toHaveLength(2)
  } finally {
    s.close()
  }
})
it.each([
  { threadId: 'stale' },
  { turnId: 'stale' },
  { command: 'changed' },
  { cwd: '/' },
  { additionalPermissions: {} },
  { proposedExecpolicyAmendment: ['printf'] },
  { proposedNetworkPolicyAmendments: [] },
  { environmentId: 'remote' },
  { kind: 'stdin' },
  { availableDecisions: ['acceptForSession'] },
])('denies inconsistent or expanding evidence %j without opening a prompt', async (extra) => {
  const s = setup()
  try {
    expect(await s.bridge.handle(s.request(1, extra), new AbortController().signal)).toEqual({
      decision: 'decline',
    })
    expect(s.asks).toHaveLength(0)
  } finally {
    s.close()
  }
})
it.each(['expired', 'revoked', 'crash-window', 'aborted'])(
  'does not grant on %s at consumption',
  async (mode) => {
    const abort = new AbortController()
    const s = setup(async () => {
      if (mode === 'aborted') abort.abort()
      return {
        choice: mode === 'expired' ? 'deny' : 'allow',
        delivered: () => {
          if (mode === 'revoked' || mode === 'crash-window') throw new Error(mode)
          return true
        },
      }
    })
    try {
      expect(await s.bridge.handle(s.request(1), abort.signal)).toEqual({ decision: 'decline' })
    } finally {
      s.close()
    }
  }
)
it('aggregates bounded questions, retains descriptions/free text and cancels without defaults', async () => {
  const s = setup((action: any) => ({
    choice: 'allow',
    value: action.input.question_id === 'q1' ? 'One' : 'Other text',
    delivered: () => true,
  }))
  const request = {
    id: 8,
    method: 'item/tool/requestUserInput',
    params: {
      threadId: 'thread',
      turnId: 'turn',
      itemId: 'question',
      questions: [
        {
          id: 'q1',
          header: 'Header',
          question: 'Choose',
          isOther: false,
          isSecret: false,
          options: [{ label: 'One', description: 'First description' }],
        },
        {
          id: 'q2',
          header: 'Header',
          question: 'Text',
          isOther: true,
          isSecret: false,
          options: null,
        },
      ],
    },
  }
  try {
    expect(await s.bridge.handle(request, new AbortController().signal)).toEqual({
      answers: { q1: { answers: ['One'] }, q2: { answers: ['Other text'] } },
    })
    expect(s.asks[0].input.options[0].description).toBe('First description')
    expect(s.asks[1].kind).toBe('input')
    const denied = setup({ choice: 'deny', delivered: () => true })
    try {
      await expect(denied.bridge.handle(request, new AbortController().signal)).rejects.toThrow(
        'cancelled'
      )
    } finally {
      denied.close()
    }
  } finally {
    s.close()
  }
})
it('keeps asking the owner however many requests a long session has had', async () => {
  const s = setup()
  const signal = new AbortController().signal
  try {
    for (let id = 0; id < 4200; id++)
      expect(await s.bridge.handle(s.request(id), signal)).toEqual({ decision: 'accept' })
    expect(s.asks).toHaveLength(4200)
    // One that was answered a moment ago is still not answered twice.
    expect(await s.bridge.handle(s.request(4199), signal)).toEqual({ decision: 'decline' })
  } finally {
    s.close()
  }
})
it('declines a second request with the id of a question that is still open', async () => {
  let open = true
  let answer!: (answer: any) => void
  const s = setup(() => {
    if (!open) return { choice: 'allow', delivered: () => true }
    open = false
    return new Promise((resolve) => (answer = resolve))
  })
  const signal = new AbortController().signal
  try {
    const first = s.bridge.handle(s.request(0), signal)
    for (let id = 1; id < 4200; id++) await s.bridge.handle(s.request(id), signal)
    expect(await s.bridge.handle(s.request(0), signal)).toEqual({ decision: 'decline' })
    expect(s.asks).toHaveLength(4200)
    answer({ choice: 'allow', delivered: () => true })
    expect(await first).toEqual({ decision: 'accept' })
  } finally {
    s.close()
  }
})
