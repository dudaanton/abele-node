import { isAbsolute, join, relative, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { knownBranches, type DeveloperEnvironment } from './developer-environment.js'
export interface PolicyPaths {
  home: string
  isolated?: boolean
  workspace: string
  sibling: string
  repository?: string
  /** Resolved `git rev-parse --absolute-git-dir` (differs from the common dir in a worktree). */
  gitdir?: string
  state: string
  developer?: DeveloperEnvironment
}
export const disabledFeatures = [
  'apps',
  'plugins',
  'remote_plugin',
  'plugin_hooks',
  'plugin_sharing',
  'hooks',
  'daemon_auto_start',
  'memories',
  'multi_agent',
  'multi_agent_v2',
  'browser_use',
  'computer_use',
  'in_app_browser',
  'in_app_chat',
  'in_app_dictation',
  'in_app_local_automation',
  'in_app_updates',
  'browser_use_external',
]
const within = (root: string, path: string) => {
  const below = relative(root, path)
  return below === '' || (below !== '..' && !below.startsWith('..' + sep) && !isAbsolute(below))
}
export function filesystem(p: PolicyPaths): Record<string, string> {
  return {
    // Codex 0.161+ widens an approved escalation to every path that is not denied,
    // unless the root itself is denied; then the approved command keeps this profile,
    // as 0.160.1 always does when deny entries exist. Most specific entries still win.
    '/': 'deny',
    ':minimal': 'read',
    [p.workspace]: 'write',
    [p.home]: 'deny',
    [p.sibling]: 'deny',
    [p.state]: 'deny',
    // Unbound diagnostic/probe profiles keep metadata protected. A bound developer
    // profile below adds only the object store and this worktree's commit files/ref.
    [join(p.workspace, '.git')]: 'read',
    ...Object.fromEntries(
      [p.repository, p.gitdir]
        .filter((path): path is string => !!path)
        .map((path) => [path, within(p.workspace, path) ? 'read' : 'deny'])
    ),
    [join(p.workspace, '.codex')]: 'read',
    '/private/tmp': 'deny',
    '/private/var/tmp': 'deny',
    ...(p.developer ? developerFilesystem(p) : {}),
  }
}
function developerFilesystem(p: PolicyPaths): Record<string, string> {
  const d = p.developer!,
    repository = p.repository,
    gitdir = p.gitdir
  const fs: Record<string, string> = {
    [d.root]: 'write',
    [d.nodeRoot]: 'read',
    [d.gitRoot]: 'read',
  }
  if (!repository || !gitdir) throw new Error('codex_git_binding_unavailable')
  if ([d.root, repository].some((path) => within(path, p.home) || within(p.home, path)))
    throw new Error('codex_developer_home_overlap')
  if (
    !within(repository, gitdir) ||
    (d.ref && (!d.ref.startsWith('refs/heads/') || !within(repository, join(repository, d.ref))))
  )
    throw new Error('codex_git_binding_unavailable')
  fs[repository] = 'read'
  fs[join(repository, 'worktrees')] = 'deny'
  fs[gitdir] = 'read'
  fs[join(repository, 'objects')] = 'write'
  for (const file of ['HEAD', 'index', 'COMMIT_EDITMSG', 'logs/HEAD'])
    for (const suffix of ['', '.lock']) fs[join(gitdir, file) + suffix] = 'write'
  if (d.ref)
    for (const file of [d.ref, 'logs/' + d.ref])
      for (const suffix of ['', '.lock']) fs[join(repository, file) + suffix] = 'write'
  return fs
}
export function shellEnvironment(
  p: PolicyPaths
): Record<string, string> & { PATH: string; HOME: string; TMPDIR: string } {
  const d = p.developer
  return {
    PATH: [...(d ? [d.nodeBin, d.gitBin] : []), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HOME: d ? join(d.root, 'home') : p.workspace,
    TMPDIR: d ? join(d.root, 'tmp') : join(p.workspace, '.abele-tmp'),
    ...(d
      ? {
          XDG_CACHE_HOME: join(d.root, 'cache'),
          npm_config_cache: join(d.root, 'cache', 'npm'),
          PYTHONPYCACHEPREFIX: join(d.root, 'cache', 'python'),
        }
      : {}),
  }
}
export function buildConfig(p: PolicyPaths) {
  const q = JSON.stringify
  return `approval_policy = "on-request"
approvals_reviewer = "user"
model_provider = "openai"
web_search = "disabled"
allow_login_shell = false
check_for_update_on_startup = false
${p.isolated ? 'cli_auth_credentials_store = "file"\n' : ''}sqlite_home = ${q(join(p.home, 'sqlite'))}
log_dir = ${q(join(p.home, 'logs'))}
default_permissions = "abele"
[analytics]
enabled = false
[feedback]
enabled = false
[otel]
exporter = "none"
trace_exporter = "none"
metrics_exporter = "none"
log_user_prompt = false
log_agent_responses = false
log_guardian_assessments = false
[features]
${disabledFeatures.map((k) => `${k} = false`).join('\n')}
[memories]
generate_memories = false
use_memories = false
[shell_environment_policy]
inherit = "none"
[shell_environment_policy.set]
${Object.entries(shellEnvironment(p))
  .map(([key, value]) => `${key} = ${q(value)}`)
  .join('\n')}
[history]
persistence = "none"
[apps._default]
enabled = false
[permissions.abele.workspace_roots]
${q(p.workspace)} = true
[permissions.abele.filesystem]
${Object.entries(filesystem(p))
  .map(([k, v]) => `${q(k)} = ${q(v)}`)
  .join('\n')}
[permissions.abele.network]
enabled = ${p.developer?.network === true}
`
}
export function launchOverrides(p: PolicyPaths): string[] {
  let section = ''
  const args: string[] = []
  for (const line of buildConfig(p).trim().split('\n')) {
    if (line.startsWith('[')) {
      section = line.slice(1, -1)
      continue
    }
    const at = line.indexOf(' = ')
    if (at < 0) throw new Error('invalid_launch_policy')
    if (
      section === 'permissions.abele.filesystem' ||
      section === 'permissions.abele.workspace_roots'
    )
      continue
    args.push('-c', `${section ? section + '.' : ''}${line.slice(0, at)}=${line.slice(at + 3)}`)
  }
  const inline = (table: Record<string, unknown>) =>
    '{ ' +
    Object.entries(table)
      .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
      .join(', ') +
    ' }'
  args.push(
    '-c',
    `permissions.abele.workspace_roots=${inline({ [p.workspace]: true })}`,
    '-c',
    `permissions.abele.filesystem=${inline(filesystem(p))}`
  )
  return args
}
/** What a thread is recorded under: the whole launch policy with the branch checked out now. The
 * branch is no part of what must stay the same, see samePolicy, but releases up to 0.4.89 compare
 * this very hash, so a node that is downgraded resumes the thread on that branch. */
export const policyFingerprint = (p: PolicyPaths) =>
  createHash('sha256').update(buildConfig(p)).digest('hex')
/** Whether a recorded fingerprint is this policy, whatever branch it was recorded on: the one
 * checked out now, none (a detached HEAD), or another branch this folder has or had. Everything
 * else in it, the network permission included, must still be the same. The launch itself grants
 * the current branch and no other. */
export function samePolicy(p: PolicyPaths, recorded: string | undefined) {
  if (recorded === policyFingerprint(p)) return true
  const { developer } = p
  if (!recorded || !developer || !p.gitdir) return false
  const onBranch = (ref: string | null) =>
    policyFingerprint({ ...p, developer: { ...developer, ref } }) === recorded
  return onBranch(null) || [...knownBranches(p.workspace, p.gitdir)].some(onBranch)
}
export function checkEffective(config: any, requirements: any, p: PolicyPaths) {
  if (requirements?.requirements?.allowRemoteControl !== false)
    throw new Error('managed_remote_control_ban_missing')
  const expected: Record<string, unknown> = {
    approval_policy: 'on-request',
    approvals_reviewer: 'user',
    model_provider: 'openai',
    web_search: 'disabled',
    allow_login_shell: false,
    check_for_update_on_startup: false,
    default_permissions: 'abele',
    sqlite_home: join(p.home, 'sqlite'),
    log_dir: join(p.home, 'logs'),
    'analytics.enabled': false,
    'feedback.enabled': false,
    'apps._default.enabled': false,
    'memories.generate_memories': false,
    'memories.use_memories': false,
    'shell_environment_policy.inherit': 'none',
    ...Object.fromEntries(
      Object.entries(shellEnvironment(p)).map(([key, value]) => [
        'shell_environment_policy.set.' + key,
        value,
      ])
    ),
    ...Object.fromEntries(disabledFeatures.map((k) => [`features.${k}`, false])),
    ...Object.fromEntries(
      ['exporter', 'trace_exporter', 'metrics_exporter'].map((k) => [`otel.${k}`, 'none'])
    ),
    ...Object.fromEntries(
      ['log_user_prompt', 'log_agent_responses', 'log_guardian_assessments'].map((k) => [
        `otel.${k}`,
        false,
      ])
    ),
  }
  for (const [key, value] of Object.entries(expected)) {
    let actual = key.split('.').reduce((v: any, k) => v?.[k], config)
    if (key === 'features.multi_agent_v2' && actual?.enabled === false) actual = false
    if (actual !== value) throw new Error(`codex_effective_config_mismatch:${key}`)
  }
  for (const key of ['mcp_servers', 'plugins'])
    if (!config[key] || Object.keys(config[key]).length)
      throw new Error('codex_unexpected_resource')
  if (config.model_providers != null && Object.keys(config.model_providers).length)
    throw new Error('codex_unexpected_model_provider')
  const profile = config.permissions?.abele
  if (
    JSON.stringify(Object.entries(profile?.workspace_roots ?? {})) !==
      JSON.stringify([[p.workspace, true]]) ||
    profile?.network?.enabled !== (p.developer?.network === true)
  )
    throw new Error('codex_permission_profile_mismatch')
  const fs = profile.filesystem ?? {},
    expectedFs = filesystem(p)
  for (const [key, value] of Object.entries(expectedFs))
    if (fs[key] !== value) throw new Error('codex_permission_profile_mismatch')
  if (Object.keys(fs).some((k) => k !== 'glob_scan_max_depth' && !(k in expectedFs)))
    throw new Error('codex_permission_profile_mismatch')
  if (
    Object.keys(profile.network).some(
      (k) => k !== 'enabled' && profile.network[k] != null && profile.network[k] !== false
    )
  )
    throw new Error('codex_permission_profile_mismatch')
  if (config.sandbox_mode != null || config.sandbox_workspace_write != null)
    throw new Error('codex_competing_sandbox_configuration')
}
