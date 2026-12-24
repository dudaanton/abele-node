import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { sendRequest } from '../../packages/node-core/src/http/send.js'

it.each([
  ['application/vnd.company.v2+json', true],
  ['application/x-ndjson', true],
  ['application/yaml', true],
  ['application/x-yaml; charset=utf-8', true],
  ['application/octet-stream', false],
])('keeps the body of %s as text: %s', async (type, text) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': type })
    res.end('{"ok":1}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address() as { port: number }
    const result = await sendRequest({
      method: 'GET',
      url: `http://127.0.0.1:${port}/`,
      headers: [],
      secrets: [],
    })
    if (text) expect(result.body).toBe('{"ok":1}')
    else expect(result.body).toContain('8 bytes')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
