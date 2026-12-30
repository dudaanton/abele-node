import { expect, it, vi } from 'vitest'
import { windowsDiscovery } from '../packages/node-client/src/windows-discovery.js'

it('passes literal ACL paths in an encoded command and fails closed on errors', () => {
  const execute = vi.fn((_file: string, _args: string[]) => undefined)
  const bridge = windowsDiscovery('C:\\state', 'powershell.exe', execute)
  expect(bridge.isPrivate("C:\\owner's state\\control.key")).toBe(true)
  const args = execute.mock.calls[0]![1]
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
  const script = Buffer.from(args[3]!, 'base64').toString('utf16le')
  expect(script).toContain("Get-Acl -LiteralPath 'C:\\owner''s state\\control.key'")
  expect(script).toContain('ReparsePoint')
  execute.mockImplementationOnce(() => {
    throw new Error('Access refused')
  })
  expect(bridge.isPrivate('C:\\state')).toBe(false)
})
