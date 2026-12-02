// node --expose-gc --import tsx scripts/soak-resources.ts
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { ClaudeEventMapper } from '../packages/provider-claude/src/stream.js'
import { NodeLsp } from '../packages/node-core/src/lsp/node.js'
import { LspService } from '../packages/node-core/src/lsp/service.js'

const root = mkdtempSync(resolve('.scratch/resource-soak-'))
const mapper = new ClaudeEventMapper()
const lsp = new NodeLsp({
  core: {
    stateDir: root,
    session: () => {
      throw new Error('gone')
    },
  },
  targets: { bound: () => null },
} as any)
const service = new LspService(root, {
  trusted: () => true,
  check: (root, path) => join(root, path),
  command: (language) =>
    language === 'typescript'
      ? { command: process.execPath, args: [resolve('tests/fixtures/fake-lsp.mjs'), 'soak'] }
      : null,
})
function sample(stage: string) {
  global.gc?.()
  console.log(
    JSON.stringify({
      stage,
      memory: process.memoryUsage(),
      active_resources: process.getActiveResourcesInfo(),
      retained_chat_messages: (mapper as any).blocks.size,
      retained_edit_sessions: (lsp as any).edited.size,
      lsp: service.resourceStats(),
    })
  )
}
try {
  writeFileSync(join(root, 'a.ts'), 'export const a = 1')
  sample('before')
  for (let batch = 0; batch < 5; batch++) {
    for (let i = 0; i < 1000; i++) {
      const id = `${batch}:${i}`
      mapper.map({
        type: 'assistant',
        message: {
          id,
          content: [
            { type: 'text', text: Array.from({ length: 1024 }, (_, n) => `${id}:${n}`).join(' ') },
          ],
        },
      })
      mapper.map({ type: 'result', subtype: 'success' })
      lsp.observe(id, 'tool', { name: 'write', input: { path: 'a.ts' } })
      await lsp.afterEdit(id)
    }
    for (let i = 0; i < 100; i++) {
      await service.open(root, 'a.ts')
      service.closeDocument(root, 'a.ts')
    }
    sample(`batch-${batch + 1}`)
  }
} finally {
  await service.stop()
  await lsp.stop()
  await new Promise((resolve) => setImmediate(resolve))
  sample('stopped')
  rmSync(root, { recursive: true, force: true })
}
