import { shortPairingFingerprint } from '@abele/node-protocol'
import { formatProgress, type Progress } from './update-progress.js'

// Keep presentation separate from the machine protocol: never mutate JSON reports.
type Report = Record<string, unknown>
const record = (value: unknown): Report =>
  value && typeof value === 'object' ? (value as Report) : {}
const line = (value: unknown) =>
  String(value ?? 'unknown')
    .replace(/\s+/g, ' ')
    .trim()
const shown = (value: unknown) => (value == null ? 'unknown' : line(value))
function provider(name: string, value: unknown) {
  const p = record(value)
  const model = line(p.model ?? record(p.configuration).model ?? 'Codex default')
  if (p.readiness === 'failed_for_now')
    return `Codex: the last check did not finish (${line(p.diagnostic)}); the next message repeats it (model: ${model}) — run: abele-node doctor`
  if (p.available === true)
    return `${name}: available (${shown(p.provider_version)})${name === 'Codex' ? `; model: ${model}` : ''}`
  if (name === 'Codex') {
    const diagnostic = line(p.diagnostic)
    if (
      diagnostic === 'codex_authentication_required' ||
      diagnostic === 'codex_chatgpt_authentication_required'
    )
      return `Codex: not logged in (model: ${model}) — run: ${line(p.login_command ?? 'codex login')}`
    if (diagnostic === 'codex_platform_confinement_uncertified')
      return `Codex: macOS required (model: ${model}) — run on macOS: abele-node doctor`
    const repairs: Record<string, [string, string]> = {
      codex_disabled: ['disabled', 'abele-node install --codex'],
      codex_executable_unavailable: ['not installed', 'npm install -g @openai/codex'],
      codex_version_unsupported: [
        'requires Codex >=0.160.1 with compatible protocol',
        'npm install -g @openai/codex',
      ],
      codex_opaque_wrapper_unsupported: [
        'native executable required',
        'abele-node install --codex-path /absolute/path/to/native/codex',
      ],
      codex_absolute_executable_required: [
        'absolute executable path required',
        'abele-node install --codex-path /absolute/path/to/native/codex',
      ],
      codex_managed_requirements_missing: [
        'administrator requirements missing (set allow_remote_control = false)',
        'sudo install -d -o root -m 0755 /etc/codex && sudoedit /etc/codex/requirements.toml',
      ],
      managed_remote_control_ban_missing: [
        'administrator remote-control ban missing (set allow_remote_control = false)',
        'sudoedit /etc/codex/requirements.toml',
      ],
      unsafe_managed_requirements: [
        'administrator requirements ownership/permissions unsafe',
        'sudo chown root /etc/codex /etc/codex/requirements.toml && sudo chmod 0755 /etc/codex && sudo chmod 0644 /etc/codex/requirements.toml',
      ],
      codex_selected_model_unavailable: [
        'selected model not available for this account',
        'abele-node install --codex-model MODEL_ID',
      ],
      codex_preflight_required: ['preflight not checked', 'abele-node doctor'],
    }
    const [reason, command] = repairs[diagnostic] ?? [
      `preflight failed (${diagnostic})`,
      'abele-node doctor',
    ]
    const found =
      p.provider_version && p.provider_version !== 'unavailable'
        ? `Codex ${shown(p.provider_version)} found, unsupported because `
        : 'Codex: '
    return `${found}${reason} (model: ${model}) — run: ${command}`
  }
  const diagnostic = line(
    p.diagnostic ?? 'Provider diagnostics missing. Run abele-node doctor after restarting the node.'
  )
  const [reason, repair] = diagnostic
    .replace(/^Claude unavailable\/incompatible: /, '')
    .split(/\. Run /, 2)
  return `${name}: unavailable — ${repair ? `${reason}; fix: ${repair.split('. Real acceptance:')[0]}` : name === 'pi' ? `pinned SDK missing; fix: ${diagnostic}` : `${diagnostic}; fix: restart the node and run abele-node doctor`}`
}
function codexLoginLines(p: Report): string[] {
  const authenticated = record(p.checks).authenticated
  return [
    `Codex home: ${shown(p.home)} (${p.home_mode === 'isolated' ? 'isolated node home' : 'user home'})`,
    `Codex login: ${authenticated === true ? 'logged in' : authenticated === false ? 'not logged in' : 'not checked; resolve the provider diagnostic and run doctor again'}`,
    ...(authenticated === false && p.login_command ? [`Run: ${line(p.login_command)}`] : []),
    ...(authenticated === false && p.api_key_login_command
      ? [
          'Or set OPENAI_API_KEY in the daemon environment, or log in with an API key:',
          `Run: ${line(p.api_key_login_command)}`,
        ]
      : []),
  ]
}
function remote(value: Report) {
  const paired = record(value.paired),
    t = record(value.tailscale)
  if (!paired.endpoint) return 'Paired/remote: disabled (local only)'
  return `Paired/remote: ${line(paired.endpoint)}; ${t.node_mapping === true ? 'Serve mapping active' : 'Serve mapping unavailable; run abele-node doctor'}`
}
function pairedListener(value: unknown) {
  const p = record(value)
  if (!p.config) return 'Remote access: no paired listener configured'
  if (p.problem)
    return `Remote access: paired configuration ${line(p.config)} is unusable: ${line(p.problem)}`
  return `Remote access: paired listener at ${line(p.endpoint)} (${line(p.config)})`
}
function checklist(ok: boolean, name: string, detail: string, fix: string) {
  return `${ok ? 'OK' : 'PROBLEM'} ${name}: ${detail}${ok ? '' : `; fix: ${fix}`}`
}
export function humanOutput(
  args: string[],
  value: unknown,
  context: { port?: number } = {}
): string {
  const r = record(value)
  switch (args[0]) {
    case 'recover-worktree-deletion':
      return list(
        value,
        'No deletion recovery records match.',
        (item) =>
          `${line(item.operation_id)} (${line(item.installation_id)}): ${line(item.reconciliation)} — ${line(item.reason)}${item.state === 'outcome_unknown' ? (item.reservation_retained === true ? '. Reservation retained; check again after the Git process/state is settled.' : '. No reservation confirmed; deletion unresolved. Check node state before proceeding.') : '. Observed without replaying removal.'}`
      )
    case 'debugger':
      return `Installed the JavaScript debugger ${line(r.version)} (${line(r.license)}, ${Object.keys(record(r.files)).length} files checked against its pinned archive).`
    case 'service':
      return [
        `Mode: ${r.mode === 'unknown' ? 'unknown' : r.mode === 'service' ? 'background service' : 'foreground'}`,
        `Service: ${r.problem ? 'unknown' : r.enabled ? 'enabled' : 'disabled'}; daemon ${r.running ? 'running' : 'stopped'}`,
        ...(r.transition_pending
          ? [
              'Service transition pending; showing recorded state without recovery. Wait for the active operation to finish before making changes.',
            ]
          : []),
        ...(r.problem ? [`Configuration problem: ${line(r.problem)}`] : []),
        `Debugger: ${r.debugger_enabled ? 'on' : 'off'}`,
        ...(r.enabled ? [`Ownership: ${shown(r.ownership)}`] : []),
        ...(r.enabled && r.ownership_help ? [line(r.ownership_help)] : []),
        pairedListener(r.paired_listener),
        ...(!r.enabled ? ['Start in a terminal: abele-node start'] : []),
      ].join('\n')
    case 'status':
      return [
        `AbeleNode: ${r.running ? 'running' : 'not running'}`,
        ...(r.mode ? [`Mode: ${r.mode === 'service' ? 'background service' : 'foreground'}`] : []),
        ...(record(r.service).enabled
          ? [
              `Service ownership: ${shown(record(r.service).ownership)}. ${shown(record(r.service).ownership_help)}`,
            ]
          : []),
        `Version: ${shown(r.version ?? record(r.runtime).version)}`,
        `Port: ${shown(r.port)}`,
        `Node ID: ${r.node_id == null ? 'not created' : line(r.node_id)}`,
        provider('Claude', r.claude),
        provider('pi', r.pi),
        ...(r.codex ? [provider('Codex', r.codex)] : []),
        remote(r),
        `Projects: ${shown(r.projects)}; workspaces: ${shown(r.workspaces)}`,
      ].join('\n')
    case 'doctor': {
      const t = record(r.tailscale),
        paired = record(r.paired)
      const lines = [
        checklist(
          Number(line(r.node).replace(/^v/, '').split('.')[0]) >= 22,
          'Node',
          line(r.node),
          'install Node.js 22 or newer'
        ),
        checklist(
          !!r.sqlite,
          'Local storage',
          r.sqlite ? 'available' : 'unavailable',
          'reinstall AbeleNode with Node.js 22 or newer'
        ),
        checklist(
          r.state_mode === '700',
          'State directory',
          `${line(r.state_dir)} (${r.state_mode ?? 'not created'})`,
          r.state_mode == null
            ? 'run abele-node start to create protected state'
            : `chmod 700 "${line(r.state_dir)}"`
        ),
        checklist(
          r.running === true,
          'Daemon',
          r.running ? `running (${shown(record(r.runtime).version)})` : 'not running',
          'run abele-node start or start the installed service'
        ),
        // A foreground daemon does not require a LaunchAgent.
        record(r.service).enabled
          ? `${record(r.service).ownership === 'recorded' ? 'OK' : 'PROBLEM'} Service ownership: ${shown(record(r.service).ownership)}. ${shown(record(r.service).ownership_help)}`
          : `OK Service: ${r.launch_agent ? 'LaunchAgent installed' : 'no LaunchAgent; use foreground start or your service manager'}`,
        ...['Claude', 'pi', ...(r.codex ? ['Codex'] : [])].map((name) => {
          const p = record(r[name.toLowerCase()])
          return `${p.available === true && p.readiness !== 'failed_for_now' ? 'OK' : 'PROBLEM'} ${provider(name, p)}`
        }),
        ...(r.codex ? codexLoginLines(record(r.codex)) : []),
        `${!paired.endpoint || t.node_mapping === true ? 'OK' : 'PROBLEM'} ${remote(r)}${paired.endpoint && t.node_mapping !== true ? '; fix: verify Tailscale prerequisites and enable Serve' : ''}`,
      ]
      if (paired.endpoint) {
        for (const [key, name, fix] of [
          [
            'present',
            'Tailscale',
            'install Tailscale and pass --tailscale-path /absolute/path/to/tailscale',
          ],
          ['logged_in', 'Tailnet login', 'run tailscale up'],
          ['magicdns', 'MagicDNS', 'enable MagicDNS in the Tailscale admin console'],
          ['https', 'HTTPS', 'enable HTTPS certificates in the Tailscale admin console'],
          [
            'endpoint_matches',
            'Paired endpoint',
            'set the paired endpoint hostname to this node’s Tailscale DNS name',
          ],
          [
            'node_mapping',
            'Serve mapping',
            'verify tailnet policy, then run abele-node serve enable --tailnet-policy-verified',
          ],
          [
            'policy_verified',
            'Tailnet policy',
            'check the tailnet ACLs, then run abele-node serve enable --tailnet-policy-verified',
          ],
        ])
          lines.push(
            checklist(
              t[key!] === true,
              name!,
              t[key!] === true ? 'ready' : 'unavailable or unverified',
              fix!
            )
          )
      }
      if (t.present === true || paired.endpoint)
        lines.push(
          checklist(
            t.local_token_unmapped === true,
            'Local token port',
            t.local_token_unmapped ? 'not exposed via Serve' : 'mapping safety unverified',
            'inspect tailscale serve status and remove any mapping to the local token port'
          )
        )
      // The legacy JSON flag describes application encryption, not the disk.
      // No volume-specific disk-encryption probe is performed by doctor.
      lines.push(
        'UNKNOWN Disk encryption: could not be determined; check FileVault or your operating system’s disk-encryption settings'
      )
      return lines.join('\n')
    }
    case 'update':
      return humanUpdate(r)
    case 'start':
      return `AbeleNode running on port ${shown(r.port)}; node ID ${shown(r.node_id)}${r.paired_port ? `; paired port ${line(r.paired_port)}` : ''}.`
    case 'stop':
      return r.stopping
        ? `Stopping AbeleNode (PID ${line(r.stopping)}).`
        : 'AbeleNode is not running.'
    case 'install':
      return `Installed LaunchAgent: ${line(r.installed)}\nRuntime: ${line(r.runtime)}`
    case 'token':
      if (args[1] === 'create')
        return [
          'Token created. Shown once; keep it only on this device, never in synced notes or settings.',
          'In Abele Settings → Nodes, add a local node:',
          'Label: any name you like',
          `URL: http://127.0.0.1:${context.port ?? 7777}`,
          `Installation token: ${line(r.token)}`,
          'Click Add node.',
        ].join('\n')
      if (args[1] === 'revoke') return `Revoked installation ${line(r.revoked)}.`
      return list(
        value,
        'No tokens.',
        (item) =>
          `${line(item.installation_id)} — ${line(item.label)} (${item.revoked ? 'revoked' : 'active'})`
      )
    case 'pair':
      if (args[1] === 'routes')
        return [
          `Canonical paired route: ${line(r.endpoint)}`,
          'Extra accepted routes:',
          ...(Array.isArray(r.accepted_routes) && r.accepted_routes.length
            ? r.accepted_routes.map((route) => line(route))
            : ['None.']),
          'TLS must be valid for each route; configure accepted_routes in the paired configuration and restart to change them.',
        ].join('\n')
      if (args[1] === 'list')
        return list(
          value,
          'No paired devices.',
          (item) =>
            `${line(item.installation_id)} — ${line(item.state)}; fingerprint ${line(item.fingerprint)}`
        )
      if (args[1] === 'invite')
        return `Pairing invitation (expires ${new Date(Number(r.expires_at)).toISOString()}):\n${fields(r)}\nPaste these invitation fields into the Abele plugin’s remote node enrollment. Keep the secret private.`
      if (args[1] === 'revoke') return `Revoked paired installation ${line(r.revoked)}.`
      if (args[1] === 'rotate') return `Rotated node key: ${fields(record(r.node_key))}`
      return `Paired installation ${line(r.installation_id)}: ${line(r.state)}; fingerprint ${line(r.device_fingerprint)}.`
    case 'approve-pair':
      if (Array.isArray(value))
        return value.length
          ? value
              .map((entry, index) => {
                const item = record(entry)
                const age =
                  Number(item.created_at) > 0
                    ? `${Math.max(0, Math.floor((Date.now() - Number(item.created_at)) / 1000))}s ago`
                    : 'age unknown'
                const name = JSON.stringify(String(item.device_name)).replace(
                  /[\p{Cc}\p{Cf}]/gu,
                  (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`
                )
                return `${index + 1}. ${name} — ${shortPairingFingerprint(String(item.fingerprint))}; ${age}; ID ${line(item.installation_id)}`
              })
              .join('\n')
          : 'No devices waiting to pair.'
      return `Approved installation ${line(r.installation_id)}; fingerprint ${shortPairingFingerprint(String(r.device_fingerprint))}.`
    case 'serve':
      return `Tailscale Serve ${args[1] === 'enable' ? 'enabled' : 'disabled'}.`
    default:
      return fields(r)
  }
}
function humanUpdate(r: Report): string {
  if (r.status === 'progress') return formatProgress(r as Progress)
  const agents = record(r.agents)
  const resumed = agents.admission_resumed ? ' Agent turns resumed.' : ''
  const next = `Next: ${line(r.next_step)}`
  switch (r.status) {
    case 'available':
    case 'checked':
    case 'up_to_date': {
      const lines = [
        `Current: ${shown(r.current)}`,
        `${r.target_kind === 'pinned' ? 'Target' : 'Latest'}: ${shown(r.target)}`,
        r.update_available
          ? 'Update available.'
          : 'No update available (installed version is equal or newer).',
      ]
      if (r.status !== 'available') lines.push(next)
      return lines.join('\n')
    }
    case 'paused': {
      const runs = Array.isArray(agents.active_runs) ? agents.active_runs : []
      const detail = runs
        .map((run) => {
          const value = record(run)
          return `${line(value.run_id)} (session ${line(value.session_id)})`
        })
        .join(', ')
      const kept = Array.isArray(agents.kept_sessions) ? agents.kept_sessions.length : 0
      const keeping = kept
        ? ` ${kept} long-lived ${kept === 1 ? 'session keeps' : 'sessions keep'} running through the restart.`
        : ''
      return (
        (runs.length
          ? `Agent turns paused; waiting for the installer to stop running agents (--force): ${detail}.`
          : r.service
            ? 'Agent turns paused; waiting for installer verification and service stop/restart.'
            : 'Agent turns paused; waiting for installer verification and deployment.') + keeping
      )
    }
    case 'warning':
      return `Warning: ${Array.isArray(r.warnings) ? line(r.warnings.at(-1)) : 'installer verification unavailable'}`
    case 'updated':
      return `Updated to ${shown(r.target)} (from ${shown(r.current)}).${resumed}\n${next}`
    case 'source':
      return `This is a source/manual installation. ${next}`
    case 'interrupted':
      return `${line(r.error)}${resumed}\n${next}`
    case 'failed':
      return `Update failed: ${line(r.error)}${resumed}\n${next}`
    default:
      return `Checking for an AbeleNode update.\n${next}`
  }
}
function fields(value: Report): string {
  return Object.entries(value)
    .map(
      ([key, item]) =>
        `${key.replaceAll('_', ' ')}: ${item && typeof item === 'object' ? fields(record(item)) : line(item)}`
    )
    .join('\n')
}
function list(value: unknown, empty: string, format: (item: Report) => string) {
  return Array.isArray(value) && value.length
    ? value.map((item) => format(record(item))).join('\n')
    : empty
}
const serveFailures: Record<string, string> = {
  tailscale_command_failed: 'Tailscale refused the command',
  tailscale_unexpected_output: 'Tailscale did not answer as expected',
  tailscale_prerequisites_missing:
    'Tailscale is not ready for Serve; run abele-node doctor and fix the Tailscale lines it reports',
  paired_listener_required:
    'The running daemon has no paired listener; enable the service with a paired configuration first',
  serve_port_occupied: 'Another Tailscale Serve mapping already uses the paired endpoint port',
  reserved_serve_port: 'The paired endpoint must not use port 443 or 80',
  local_token_mapped:
    'Tailscale Serve exposes the local token port; remove that mapping before enabling Serve',
  local_token_backend_refused: 'The paired backend port must differ from the local port',
  remove_owned_mapping_first:
    'A different Serve mapping is recorded for this node; run abele-node serve disable first',
  serve_mapping_unverified: 'Tailscale accepted the command but the mapping could not be verified',
  serve_mapping_not_owned: 'This node did not create the current Serve mapping',
  serve_ownership_uncertain:
    'It is not certain this node created the current Serve mapping; inspect tailscale serve status',
  serve_mapping_changed: 'The Serve mapping was changed outside AbeleNode; it was left untouched',
}
/** Subprocesses can report uncaught exceptions on stderr. Show their reason,
 * never the source excerpt, stack frames, or Node's loader internals. */
export function errorMessage(error: unknown): string {
  const raw = String(error instanceof Error ? error.message : error)
  const exception = raw.match(/^(?:[A-Za-z]*Error):\s*(.+)$/m)
  if (exception) return exception[1]!.trim()
  return raw.split(/\n\s+at\s/)[0]!.trim()
}
export function humanError(error: unknown) {
  const message = line(errorMessage(error))
  const launchFailures: Record<string, string> = {
    launch_agent_stop_unconfirmed:
      'Could not confirm that the AbeleNode service and its daemon stopped',
    launch_agent_load_unconfirmed: 'Could not confirm that the AbeleNode service loaded',
    launch_agent_start_unconfirmed: 'Could not confirm that the AbeleNode service started',
    launch_agent_state_unconfirmed: 'Could not confirm the AbeleNode service state',
  }
  const launchCode = message.split(':', 1)[0]!
  if (Object.hasOwn(launchFailures, launchCode))
    return `${launchFailures[launchCode]}. (${launchCode})`
  if (Object.hasOwn(serveFailures, launchCode)) {
    const detail = message.slice(launchCode.length + 1).trim()
    return `${serveFailures[launchCode]}${detail ? `: ${detail.replace(/[.!]+$/, '')}` : ''}. (${launchCode})`
  }
  if (message.startsWith('missing_--'))
    return `Provide a value for ${message.slice(8)}. (missing_option)`
  if (record(error).name === 'ZodError')
    return 'The configuration is invalid; check the supplied options and paired configuration. (invalid_configuration)'
  const code = /^[a-z][a-z0-9_]+$/.test(message)
    ? message
    : message.startsWith('Usage:')
      ? 'invalid_command'
      : line(record(error).code ?? 'command_failed')
  const explanation = message.startsWith('Usage:')
    ? message
    : /^[a-z][a-z0-9_]+$/.test(message)
      ? `Could not complete the command: ${message.replaceAll('_', ' ')}`
      : `Could not complete the command: ${message}`
  return `${explanation.replace(/[.!]+$/, '')}. (${code})`
}
