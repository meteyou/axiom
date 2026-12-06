import type { McpCredentialValues, McpServer, McpServerPayload } from '~/api/mcp'
import { useMcpApi } from '~/api/mcp'

const POLL_INTERVAL_MS = 1500

export function useMcpServers() {
  const mcpApi = useMcpApi()

  const servers = ref<McpServer[]>([])
  const loading = ref(false)
  const error = ref<string | null>(null)
  let pollTimer: ReturnType<typeof setTimeout> | null = null

  function schedulePoll(): void {
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = null
    if (servers.value.some(server => server.enabled && server.state === 'connecting')) {
      pollTimer = setTimeout(() => { void fetchServers({ silent: true }) }, POLL_INTERVAL_MS)
    }
  }

  async function fetchServers(options: { silent?: boolean } = {}): Promise<void> {
    if (!options.silent) loading.value = true
    try {
      servers.value = (await mcpApi.listServers()).servers
      if (!options.silent) error.value = null
    } catch (err) {
      error.value = (err as Error).message
    } finally {
      loading.value = false
      schedulePoll()
    }
  }

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    error.value = null
    try {
      await action()
      await fetchServers({ silent: true })
      return true
    } catch (err) {
      error.value = (err as Error).message
      return false
    }
  }

  onBeforeUnmount(() => {
    if (pollTimer) clearTimeout(pollTimer)
  })

  return {
    servers,
    loading,
    error,
    fetchServers,
    createServer: (payload: McpServerPayload, credentials: McpCredentialValues = {}) => run(async () => {
      await mcpApi.createServer(payload)
      if (Object.keys(credentials).length > 0) await mcpApi.setCredentials(payload.name, credentials)
    }),
    updateServer: (name: string, payload: McpServerPayload, credentials: McpCredentialValues = {}) => run(async () => {
      await mcpApi.updateServer(name, payload)
      if (Object.keys(credentials).length > 0) await mcpApi.setCredentials(payload.name, credentials)
    }),
    setEnabled: (name: string, enabled: boolean) => run(() => mcpApi.setEnabled(name, enabled)),
    deleteServer: (name: string) => run(() => mcpApi.deleteServer(name)),
    signOut: (name: string) => run(() => mcpApi.signOut(name)),
  }
}
