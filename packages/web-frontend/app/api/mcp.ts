export type McpServerState = 'connected' | 'connecting' | 'disconnected' | 'failed'

export interface McpServer {
  name: string
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string | null
  enabled: boolean
  description: string | null
  state: McpServerState
  error: string | null
  stderrTail: string | null
  toolCount: number
}

export interface McpServerPayload {
  name: string
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  enabled: boolean
}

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

  return { listServers, createServer, updateServer, setEnabled, deleteServer }
}
