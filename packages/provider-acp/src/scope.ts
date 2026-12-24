import { RunScopes } from '@abele/provider-claude'
/** In the environment of the agent and of everything it starts. */
export const ACP_PROCESS_MARKER = 'ABELE_ACP_RUN_MARKER'
export const acpScopes = new RunScopes('acp-runs', 'acp')
