import type {
  ProviderEventSink,
  ProviderRun,
  TurnContext,
  ProcessIdentity,
  LiveSession,
  LiveSessionContext,
  LiveSessionSettings,
  LiveSessionSink,
} from '@abele/provider-contract'
import { ProcessSupervisor, systemProcessProbe } from '@abele/provider-claude'
import { discoverCodex, requireManagedFile, type CodexExecutable } from './discovery.js'
import { realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { ensureSchemas, doctorCodex, type CodexDoctorReport } from './doctor.js'
import { startCodexTurn } from './worker.js'
import { startCodexLiveSession } from './live.js'
import type { NativeBinding } from './thread.js'
import {
  ensureCodexState,
  prepareCodexHome,
  resolveCodexHome,
  assertCodexLayout,
  type CodexHome,
} from './home.js'
import { CodexDiscoveryError } from './discovery.js'
import { codexExecutionGates, codexExecutionError, codexExecutionEvidence } from './gates.js'
import { CodexProcessInventory } from './processes.js'
import { readProcessScope } from './scope.js'
import {
  prepareDeveloperEnvironment,
  missingDeveloperDependencies,
} from './developer-environment.js'
export interface CodexOptions {
  stateDir: string
  home?: string
  executable?: string
  enabled?: boolean
  model?: string
  deadlineMs?: number
  permissionTtlMs?: number
  allowBypass?: boolean
}
/** What the last check says about the next launch. `failed_for_now`: only this check failed, and
 * every launch repeats it. `failed`: nothing changes until the owner acts and runs doctor. */
export type CodexReadiness = 'ready' | 'checking' | 'failed_for_now' | 'failed'
/** Codex did not answer in time, was lost, or was being replaced; its login and policy are not
 * in doubt. Anything not named here stays off until the owner acts. */
const FOR_NOW =
  /^(?:codex_(?:rpc_timeout|executable_timeout|executable_identity_changed|transport_closed|truncated_stream|write_failed|spawn_failed|process_identity_unconfirmed|process_inventory_unavailable(?::.*)?)|process_(?:cleanup_unconfirmed|probe_unavailable|inventory_unavailable))$/
export class CodexProviderAdapter {
  /** What the newest finished check found; it stays in force while another one runs. */
  private outcome: Exclude<CodexReadiness, 'checking'> = 'failed'
  private checking = 0
  private checksBegun = 0
  private newestFinished = 0
  private preflightReport?: CodexDoctorReport
  /** Whether a message may be accepted. A launch never relies on it: it runs its own check. */
  get available() {
    return this.outcome === 'ready' || this.outcome === 'failed_for_now'
  }
  /** Owner sessions keep one app-server and its thread between messages. */
  get liveAvailable() {
    return this.available
  }
  readonly detachable = false
  readonly configuration: Record<string, any>
  protected executable?: CodexExecutable
  private readonly homeSelection: CodexHome
  constructor(protected options: CodexOptions) {
    this.options = { ...options, model: options.model || undefined }
    this.homeSelection = resolveCodexHome(options.home)
    const deadline = options.deadlineMs ?? 1800000,
      ttl = options.permissionTtlMs ?? 60000
    if (
      !isAbsolute(options.stateDir) ||
      !Number.isSafeInteger(deadline) ||
      deadline < 1000 ||
      deadline > 1800000 ||
      !Number.isSafeInteger(ttl) ||
      ttl < 1 ||
      ttl > 3600000 ||
      (options.model && !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.model))
    )
      throw new Error('invalid_codex_configuration')
    let rejectedVersion: string | undefined
    let diagnostic = 'codex_disabled'
    if (options.enabled !== false) {
      try {
        this.executable = discoverCodex({ executable: options.executable })
        diagnostic = codexExecutionError(this.executable?.version) ?? 'codex_preflight_required'
      } catch (error) {
        if (error instanceof CodexDiscoveryError) rejectedVersion = error.version
        const code = error instanceof Error ? error.message : ''
        diagnostic = /^codex_[a-z_]+$/.test(code) ? code : 'codex_executable_unavailable'
      }
    }
    this.configuration = {
      home: this.homeSelection.home,
      home_mode: this.homeSelection.mode,
      model: this.options.model || null,
      version: this.executable?.version ?? rejectedVersion ?? null,
      deadline_ms: deadline,
      permission_ttl_ms: ttl,
      diagnostic,
      accounts: ['default'],
      efforts: ['low', 'medium', 'high', 'xhigh'],
      permission_modes: ['manual', ...(options.allowBypass ? ['bypassPermissions'] : [])],
      approval_mode: 'on-request',
      per_action_approval: false,
      workspace_actions_without_approval: true,
      approval_policy:
        'Ask is unsupported and blocks execution. Explicit operator-enabled bypass permits workspace operations without prompts. Permission expansion and session grants remain denied.',
    }
  }
  protected async inspect(): Promise<CodexDoctorReport> {
    // Each preflight pins the current launcher target, not a previous version directory.
    this.executable = discoverCodex({ executable: this.options.executable })
    this.configuration.version = this.executable.version
    this.executable.recheck()
    return doctorCodex(
      {
        stateDir: this.options.stateDir,
        executable: this.executable.executable,
        model: this.options.model,
      },
      this.homeSelection
    )
  }
  async prepare() {
    await this.check()
    return this.available
  }
  /** A launch goes on only after a check of its own that found everything in order, with the
   * executable that check looked at. */
  protected async launchCheck() {
    const { passed, diagnostic, executable } = await this.check()
    if (!passed) throw new Error(diagnostic)
    return executable
  }
  /** Checks may overlap. Each caller gets its own result; the newest one decides the state. */
  private async check() {
    if (this.options.enabled === false)
      return { passed: false, diagnostic: String(this.configuration.diagnostic) }
    const id = ++this.checksBegun
    let report: CodexDoctorReport | undefined, executable: CodexExecutable | undefined
    let diagnostic: string, failure: unknown
    this.checking++
    try {
      const inspection = this.inspect()
      // Set before the inspection first waits; another check may replace it afterwards.
      executable = this.executable
      report = await inspection
      diagnostic = report.diagnostic
    } catch (error) {
      failure = error
      const code = error instanceof Error ? error.message : ''
      diagnostic = /^codex_[a-z_]+$/.test(code)
        ? code
        : (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'codex_executable_unavailable'
          : 'codex_preflight_failed'
    } finally {
      this.checking--
    }
    const passed = report?.available === true
    if (id > this.newestFinished) {
      this.newestFinished = id
      this.preflightReport = report
      this.configuration.diagnostic = diagnostic
      if (failure instanceof CodexDiscoveryError) {
        this.executable = undefined
        this.configuration.version = failure.version ?? null
      }
      this.outcome = passed ? 'ready' : FOR_NOW.test(diagnostic) ? 'failed_for_now' : 'failed'
    }
    return { passed, diagnostic, executable }
  }
  sessionDefaults(): LiveSessionSettings {
    // The model is Codex's own selection unless the node overrides it; a thread keeps it.
    return {
      model: this.options.model ?? 'default',
      effort: 'default',
      account: 'default',
      permission_mode: 'manual',
    }
  }
  validateSettings(settings: Partial<LiveSessionSettings>) {
    const defaults = this.sessionDefaults()
    if (
      (settings.model !== undefined && settings.model !== defaults.model) ||
      (settings.effort !== undefined &&
        !['default', 'low', 'medium', 'high', 'xhigh'].includes(settings.effort)) ||
      (settings.account !== undefined && settings.account !== 'default') ||
      (settings.permission_mode !== undefined &&
        !this.configuration.permission_modes.includes(settings.permission_mode))
    )
      throw new Error('codex_setting_unsupported')
  }
  configurationForTurn(_turn: unknown) {
    return this.configuration
  }
  capabilities() {
    return {
      provider: 'codex',
      provider_version: this.configuration.version ?? 'unavailable',
      available: this.available,
      readiness: this.checking ? 'checking' : this.outcome,
      diagnostic: this.configuration.diagnostic,
      home: this.configuration.home,
      home_mode: this.configuration.home_mode,
      model: this.preflightReport?.model ?? this.options.model ?? 'Codex default',
      ...(this.preflightReport?.checks ? { checks: this.preflightReport.checks } : {}),
      ...(this.preflightReport?.login_command
        ? { login_command: this.preflightReport.login_command }
        : {}),
      ...(this.preflightReport?.api_key_login_command
        ? { api_key_login_command: this.preflightReport.api_key_login_command }
        : {}),
      configuration: this.configuration,
      gates: codexExecutionGates(process.platform, this.configuration.version ?? 'unknown'),
      capabilities: {
        long_lived_sessions: this.available
          ? { status: 'supported', evidence: 'app-server-thread; turn-steer; thread-compact' }
          : { status: 'unsupported', reason: this.configuration.diagnostic },
        ...(this.available
          ? {
              steering: { status: 'supported', evidence: 'turn/steer' },
              compaction: { status: 'supported', evidence: 'thread/compact/start; token usage' },
            }
          : {}),
        execution: {
          status: this.available ? 'supported' : 'unverified',
          evidence: this.available
            ? codexExecutionEvidence(this.executable?.version ?? '')
            : undefined,
          reason: this.available
            ? undefined
            : (codexExecutionError(this.executable?.version) ?? this.configuration.diagnostic),
        },
      },
    }
  }
  async reconcile(evidence: ProcessIdentity[], directory?: string) {
    if (!directory) {
      await ProcessSupervisor.cleanup(evidence, 100, systemProcessProbe)
      return
    }
    const marker = readProcessScope(this.options.stateDir, directory)
    const inventory = new CodexProcessInventory(marker, () => {})
    inventory.add(evidence)
    await inventory.cleanup()
  }
  /** Every launch: fresh preflight, gates, layout and schema checks, then the policy paths. */
  private async launchPaths(cwd: string, network = false) {
    const executable = await this.launchCheck()
    requireManagedFile()
    const gateError = codexExecutionError(executable?.version)
    if (gateError) throw new Error(gateError)
    if (!executable) throw new Error('codex_executable_unavailable')
    const state = realpathSync(this.options.stateDir),
      workspace = realpathSync(cwd)
    if (state !== this.options.stateDir || workspace !== cwd)
      throw new Error('codex_state_workspace_overlap')
    assertCodexLayout(state, workspace)
    ensureCodexState(state)
    const home = prepareCodexHome(this.homeSelection)
    assertCodexLayout(home, workspace, false)
    const schemas = mkdtempSync(join(state, 'schema-check-'))
    try {
      await ensureSchemas(executable, schemas)
    } finally {
      rmSync(schemas, { recursive: true, force: true })
    }
    const common = spawnSync(
      '/usr/bin/git',
      ['rev-parse', '--git-common-dir', '--absolute-git-dir'],
      {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 4096,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_OPTIONAL_LOCKS: '0',
        },
      }
    )
    const [commonDir, gitDir] = common.stdout.trim().split('\n')
    if (common.status !== 0 || !commonDir || !gitDir)
      throw new Error('codex_git_binding_unavailable')
    const paths = {
      home,
      isolated: this.homeSelection.mode === 'isolated',
      state,
      workspace,
      sibling: dirname(workspace),
      repository: realpathSync(resolve(workspace, commonDir)),
      gitdir: realpathSync(gitDir),
      developer: prepareDeveloperEnvironment(state, workspace, network),
    }
    return { executable, paths }
  }
  async startTurn(turn: TurnContext, sink: ProviderEventSink): Promise<ProviderRun> {
    this.requireExplicitBypass(turn.permission_mode)
    const { executable, paths } = await this.launchPaths(turn.cwd, turn.codex_network_enabled)
    if (missingDeveloperDependencies(turn.cwd))
      sink.event({
        type: 'codex.dependencies.warning',
        data: { network_enabled: turn.codex_network_enabled === true },
      })
    return startCodexTurn(
      {
        executable,
        paths,
        model: this.options.model,
        deadlineMs: this.configuration.deadline_ms,
        turn,
      },
      sink
    )
  }
  async startSession(
    context: LiveSessionContext & { native_binding?: NativeBinding },
    sink: LiveSessionSink
  ): Promise<LiveSession> {
    this.validateSettings(context.settings)
    this.requireExplicitBypass(context.settings.permission_mode)
    const { executable, paths } = await this.launchPaths(context.cwd, context.codex_network_enabled)
    if (missingDeveloperDependencies(context.cwd))
      sink.event({
        type: 'codex.dependencies.warning',
        data: { network_enabled: context.codex_network_enabled === true },
      })
    return startCodexLiveSession({ executable, paths, model: this.options.model, context }, sink)
  }
  private requireExplicitBypass(mode?: string) {
    if (mode !== 'bypassPermissions') throw new Error('interactive_approval_unsupported')
    if (!this.options.allowBypass) throw new Error('codex_bypass_unavailable')
  }
}
