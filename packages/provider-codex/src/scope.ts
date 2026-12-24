import { RunScopes } from '@abele/provider-claude'
const scopes = new RunScopes('codex-runs', 'codex')
export const createProcessScope = (state: string, runId: string) => scopes.create(state, runId)
export const readProcessScope = (state: string, directory: string) => scopes.read(state, directory)
