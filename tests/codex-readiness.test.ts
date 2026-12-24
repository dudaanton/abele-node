import { it, expect } from 'vitest'
import { CodexProviderAdapter } from '../packages/provider-codex/src/adapter.js'
import { codexExecutionGates } from '../packages/provider-codex/src/gates.js'

class Adapter extends CodexProviderAdapter {
  report: any = {
    available: true,
    diagnostic: 'ready',
    checks: { authenticated: true, model_available: true },
  }
  constructor() {
    super({ stateDir: '/fixture/state', model: 'fixture-small' })
  }
  protected async inspect() {
    return this.report
  }
  launch() {
    return this.launchCheck()
  }
}
it('enables only after successful doctor preflight and withdraws readiness on recheck failure', async () => {
  const adapter = new Adapter()
  expect(adapter.available).toBe(false)
  await adapter.prepare()
  expect(adapter.available).toBe(true)
  adapter.report = { available: false, diagnostic: 'managed_remote_control_ban_missing' }
  await adapter.prepare()
  expect(adapter.available).toBe(false)
  expect(adapter.capabilities().diagnostic).toBe('managed_remote_control_ban_missing')
})
it.each([
  'codex_chatgpt_authentication_required',
  'codex_selected_model_required',
  'codex_selected_model_unavailable',
  'codex_schema_fingerprint_mismatch',
])('keeps the doctor error %s without execution', async (diagnostic) => {
  const adapter = new Adapter()
  adapter.report = { available: false, diagnostic }
  await adapter.prepare()
  expect(adapter.available).toBe(false)
  expect(adapter.capabilities().diagnostic).toBe(diagnostic)
})
it('leaves model selection to Codex unless explicitly overridden', () => {
  const automatic = new CodexProviderAdapter({ stateDir: '/fixture/state', enabled: false })
  expect(automatic.configuration.model).toBeNull()
  expect(automatic.capabilities()).toMatchObject({ model: 'Codex default' })
  expect(new Adapter().configuration.model).toBe('fixture-small')
})
it('honours explicit opt-out even with an executable and never runs preflight', async () => {
  const adapter = new Adapter()
  const disabled = new (class extends CodexProviderAdapter {
    protected async inspect(): Promise<never> {
      throw new Error('must_not_inspect')
    }
  })({ stateDir: '/fixture/state', enabled: false, executable: '/fixture/codex' })
  expect(await disabled.prepare()).toBe(false)
  expect(disabled.capabilities().diagnostic).toBe('codex_disabled')
  expect(adapter.available).toBe(false)
})
it('retains the doctor login command and checks in daemon status capabilities', async () => {
  const adapter = new Adapter()
  adapter.report = {
    available: false,
    diagnostic: 'codex_authentication_required',
    checks: { authenticated: false },
    login_command: 'codex login',
  }
  await adapter.prepare()
  expect(adapter.capabilities()).toMatchObject({
    checks: { authenticated: false },
    login_command: 'codex login',
  })
})
it('uses accepted sampled-inventory/marker parity, without treating live acceptance as a prerequisite', () => {
  const gates = codexExecutionGates('darwin')
  expect(gates.find((g) => g.name === 'detached_descendants')).toMatchObject({ status: 'verified' })
  expect(gates.filter((g) => g.error)).toEqual([])
  expect(gates.find((g) => g.name === 'live_acceptance')?.status).toBe('unverified')
})
it.each([
  'codex_rpc_timeout',
  'codex_transport_closed',
  'codex_executable_timeout',
  'codex_process_inventory_unavailable:process_probe_unavailable',
])('fails one launch on %s and checks again on the next one', async (diagnostic) => {
  const adapter = new Adapter()
  await adapter.prepare()
  adapter.report = { available: false, diagnostic }
  await expect(adapter.launch()).rejects.toThrow(diagnostic)
  // The next message is still accepted; its own launch repeats the whole check.
  expect(adapter.available).toBe(true)
  expect(adapter.liveAvailable).toBe(true)
  expect(adapter.capabilities()).toMatchObject({ diagnostic, readiness: 'failed_for_now' })
  adapter.report = { available: true, diagnostic: 'ready' }
  await adapter.launch()
  expect(adapter.capabilities()).toMatchObject({ diagnostic: 'ready', readiness: 'ready' })
})
it('accepts messages after a boot whose check failed for now', async () => {
  const adapter = new Adapter()
  adapter.report = { available: false, diagnostic: 'codex_rpc_timeout' }
  await adapter.prepare()
  expect(adapter.available).toBe(true)
})
it.each(['codex_authentication_required', 'managed_remote_control_ban_missing'])(
  'stays off after %s until the owner has the check repeated',
  async (diagnostic) => {
    const adapter = new Adapter()
    await adapter.prepare()
    adapter.report = { available: false, diagnostic }
    await expect(adapter.launch()).rejects.toThrow(diagnostic)
    expect(adapter.available).toBe(false)
    expect(adapter.capabilities()).toMatchObject({ readiness: 'failed' })
    adapter.report = { available: true, diagnostic: 'ready' }
    expect(await adapter.prepare()).toBe(true)
  }
)
it('keeps the last result until a new check is over, and the newest check decides', async () => {
  const adapter = new Adapter()
  await adapter.prepare()
  const checks: ((report: any) => void)[] = []
  Object.assign(adapter, { inspect: () => new Promise((done) => checks.push(done)) })
  const older = adapter.launch(),
    newer = adapter.prepare()
  expect(adapter.available).toBe(true)
  expect(adapter.capabilities()).toMatchObject({ readiness: 'checking', diagnostic: 'ready' })
  checks[1]!({ available: false, diagnostic: 'codex_authentication_required' })
  expect(await newer).toBe(false)
  // The older launch has its own answer, which does not switch Codex on again.
  checks[0]!({ available: true, diagnostic: 'ready' })
  await older
  expect(adapter.available).toBe(false)
  expect(adapter.capabilities().diagnostic).toBe('codex_authentication_required')
})
