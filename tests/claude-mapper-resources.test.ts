import { it, expect } from 'vitest'
import { ClaudeEventMapper } from '../packages/provider-claude/src/stream.js'

it('releases completed turn snapshots in a long-lived chat', () => {
  const mapper = new ClaudeEventMapper()
  for (let turn = 0; turn < 1000; turn++) {
    mapper.map({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: String(turn) } },
    })
    mapper.map({
      type: 'assistant',
      message: { id: String(turn), content: [{ type: 'text', text: 'x'.repeat(8192) }] },
    })
    mapper.map({ type: 'result', subtype: 'success' })
  }
  expect((mapper as any).blocks.size).toBe(0)
  expect((mapper as any).messages.size).toBe(0)
})
