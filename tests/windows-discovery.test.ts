import { expect, it, vi } from 'vitest'
import { windowsDiscovery } from '../packages/node-client/src/windows-discovery.js'

it('passes literal ACL paths in an encoded command and fails closed on errors', () => {
  const execute = vi.fn((_file: string, _args: string[]) => undefined)
  const bridge = windowsDiscovery('C:\\state', 'powershell.exe', execute)
  expect(bridge.checkState("C:\\owner's state", 'first')).toBeUndefined()
  expect(bridge.checkState("C:\\owner's state", 'first')).toBeUndefined()
  expect(execute).toHaveBeenCalledTimes(1)
  const args = execute.mock.calls[0]![1]
  expect(args.slice(0, 3)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive'])
  const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
  expect(script).toContain("$root = 'C:\\owner''s state'")
  expect(script).toContain('ReparsePoint')
  execute.mockImplementationOnce(() => {
    throw new Error('Access refused')
  })
  expect(bridge.checkState('C:\\state', 'changed')).toContain('Access refused')
})
