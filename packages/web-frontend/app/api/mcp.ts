export type McpServerState = 'connected' | 'connecting' | 'disconnected' | 'failed' | 'needs_credential' | 'needs_sign_in'

export type McpCredentialMode = 'shared' | 'per_user' | 'per_user_or_shared'

// Used in the template of McpServerFormDialog.vue; Fallow does not resolve it.
// fallow-ignore-next-line unused-export
export const MCP_CREDENTIAL_MODES: readonly McpCredentialMode[] = ['shared', 'per_user', 'per_user_or_shared']

export interface McpPlaceholderStatus {
  name: string
  configured: boolean
  maskedValue: string
}

export interface McpServerOAuth {
  signedIn: boolean
  clientId: string | null
  scope: string | null
  hasClientSecret: boolean
}

export interface McpToolView {
  name: string
  title: string | null
  description: string | null
  annotations: { readOnly: boolean | null; destructive: boolean | null; idempotent: boolean | null; openWorld: boolean | null }
  hidden: boolean
}

export type McpTestResult =
  | { ok: true; toolCount: number; tools: McpToolView[]; instructions: string | null }
  | { ok: false; error: string; stderrTail: string | null }

export interface McpServer {
  name: string
  kind: 'stdio' | 'http'
  command: string | null
  args: string[]
  env: Record<string, string>
  cwd: string | null
  url: string | null
  headers: Record<string, string>
  placeholders: McpPlaceholderStatus[]
  /** Set for HTTP servers without an Authorization header, which sign in with OAuth. */
  oauth: McpServerOAuth | null
  enabled: boolean
  description: string | null
  credentialMode: McpCredentialMode
  /** Users with a complete own credential; null in `shared` mode. */
  ownCredentialCount: number | null
  state: McpServerState
  error: string | null
  stderrTail: string | null
  instructions: string | null
  /** Seconds; null means the default. */
  timeout: number | null
  hiddenTools: string[]
  toolCount: number
  tools: McpToolView[]
}

export type McpServerPayload = {
  name: string
  enabled: boolean
  description: string
  timeout: number | null
  hiddenTools: string[]
  credentialMode: McpCredentialMode
} & (
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string>; cwd?: string }
  | {
      kind: 'http'
      url: string
      headers: Record<string, string>
      /** clientSecret: omitted keeps the stored secret, null clears it. */
      oauth?: { clientId?: string; scope?: string; clientSecret?: string | null } | null
    }
)

type McpSignInStart =
  | { status: 'completed'; server: McpServer }
  | { status: 'pending'; loginId: string; authUrl: string; usesCallback: boolean }

type McpSignInStatus =
  | { status: 'pending' }
  | { status: 'error'; error: string }
  | { status: 'completed'; server: McpServer }

/** Placeholder name to new value; null clears the stored value. */
export type McpCredentialValues = Record<string, string | null>

export interface McpImportResult {
  name: string
  kind: 'stdio' | 'http' | null
  status: 'create' | 'replace' | 'exists' | 'invalid'
  error: string | null
  placeholders: string[]
}

/** A server as the signed-in user sees it; `placeholders` are only the user's own values. */
export interface McpUserServer {
  name: string
  kind: 'stdio' | 'http'
  description: string | null
  credentialMode: McpCredentialMode
  credentialSource: 'own' | 'shared' | 'none'
  placeholders: McpPlaceholderStatus[]
  /** The user's own OAuth sign-in; null when the server offers none. */
  oauth: { signedIn: boolean } | null
  state: McpServerState
  error: string | null
  toolCount: number
}

export function useMcpApi() {
  const { apiFetch } = useApi()

  const listServers = () => apiFetch<{ servers: McpServer[] }>('/api/mcp/servers')
  const createServer = (payload: McpServerPayload) =>
    apiFetch<{ server: McpServer }>('/api/mcp/servers', { method: 'POST', body: JSON.stringify(payload) })
  const updateServer = (name: string, payload: McpServerPayload) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(payload) })
  const importServers = (snippet: string, options: { replace?: string[]; dryRun?: boolean } = {}) =>
    apiFetch<{ results: McpImportResult[] }>('/api/mcp/servers/import', { method: 'POST', body: JSON.stringify({ snippet, ...options }) })
  const testServer = (payload: McpServerPayload, credentials: McpCredentialValues, previousName?: string) =>
    apiFetch<McpTestResult>('/api/mcp/servers/test', { method: 'POST', body: JSON.stringify({ ...payload, credentials, ...(previousName ? { previousName } : {}) }) })
  const setEnabled = (name: string, enabled: boolean) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) })
  const deleteServer = (name: string) =>
    apiFetch<{ success: boolean }>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'DELETE' })

  const setCredentials = (name: string, values: McpCredentialValues) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}/credentials`, { method: 'PUT', body: JSON.stringify({ values }) })

  const startSignIn = (name: string) =>
    apiFetch<McpSignInStart>(`/api/mcp/servers/${encodeURIComponent(name)}/oauth/start`, { method: 'POST', body: '{}' })
  const getSignInStatus = (loginId: string) =>
    apiFetch<McpSignInStatus>(`/api/mcp/oauth/status/${encodeURIComponent(loginId)}`)
  const completeSignIn = (name: string, loginId: string, redirectUrl: string) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}/oauth/complete`, {
      method: 'POST',
      body: JSON.stringify({ loginId, redirectUrl }),
    })
  const signOut = (name: string) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}/oauth`, { method: 'DELETE' })

  const listOwnServers = () => apiFetch<{ servers: McpUserServer[] }>('/api/mcp/me/servers')
  const setOwnCredentials = (name: string, values: McpCredentialValues) =>
    apiFetch<{ server: McpUserServer }>(`/api/mcp/me/servers/${encodeURIComponent(name)}/credentials`, { method: 'PUT', body: JSON.stringify({ values }) })
  const clearOwnCredentials = (name: string) =>
    apiFetch<{ server: McpUserServer }>(`/api/mcp/me/servers/${encodeURIComponent(name)}/credentials`, { method: 'DELETE' })

  const startOwnSignIn = (name: string) =>
    apiFetch<McpSignInStart>(`/api/mcp/me/servers/${encodeURIComponent(name)}/oauth/start`, { method: 'POST', body: '{}' })
  const getOwnSignInStatus = (loginId: string) =>
    apiFetch<McpSignInStatus>(`/api/mcp/me/oauth/status/${encodeURIComponent(loginId)}`)
  const completeOwnSignIn = (name: string, loginId: string, redirectUrl: string) =>
    apiFetch<{ server: McpUserServer }>(`/api/mcp/me/servers/${encodeURIComponent(name)}/oauth/complete`, {
      method: 'POST',
      body: JSON.stringify({ loginId, redirectUrl }),
    })
  const ownSignOut = (name: string) =>
    apiFetch<{ server: McpUserServer }>(`/api/mcp/me/servers/${encodeURIComponent(name)}/oauth`, { method: 'DELETE' })

  return { listOwnServers, setOwnCredentials, clearOwnCredentials, startOwnSignIn, getOwnSignInStatus, completeOwnSignIn, ownSignOut, listServers, createServer, importServers, testServer, updateServer, setEnabled, deleteServer, setCredentials, startSignIn, getSignInStatus, completeSignIn, signOut }
}
