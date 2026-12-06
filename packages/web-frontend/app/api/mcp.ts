export type McpServerState = 'connected' | 'connecting' | 'disconnected' | 'failed' | 'needs_credential'

export interface McpPlaceholderStatus {
  name: string
  configured: boolean
  maskedValue: string
}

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
  enabled: boolean
  description: string | null
  state: McpServerState
  error: string | null
  stderrTail: string | null
  toolCount: number
}

export type McpServerPayload = {
  name: string
  enabled: boolean
  description: string
} & (
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string>; cwd?: string }
  | { kind: 'http'; url: string; headers: Record<string, string> }
)

/** Placeholder name to new value; null clears the stored value. */
export type McpCredentialValues = Record<string, string | null>

export function useMcpApi() {
  const { apiFetch } = useApi()

  const listServers = () => apiFetch<{ servers: McpServer[] }>('/api/mcp/servers')
  const createServer = (payload: McpServerPayload) =>
    apiFetch<{ server: McpServer }>('/api/mcp/servers', { method: 'POST', body: JSON.stringify(payload) })
  const updateServer = (name: string, payload: McpServerPayload) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify(payload) })
  const setEnabled = (name: string, enabled: boolean) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}/enabled`, { method: 'PUT', body: JSON.stringify({ enabled }) })
  const deleteServer = (name: string) =>
    apiFetch<{ success: boolean }>(`/api/mcp/servers/${encodeURIComponent(name)}`, { method: 'DELETE' })

  const setCredentials = (name: string, values: McpCredentialValues) =>
    apiFetch<{ server: McpServer }>(`/api/mcp/servers/${encodeURIComponent(name)}/credentials`, { method: 'PUT', body: JSON.stringify({ values }) })

  return { listServers, createServer, updateServer, setEnabled, deleteServer, setCredentials }
}
