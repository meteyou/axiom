import type { McpConnectionInfo, McpPlaceholderStatus, McpServerEntry } from '@axiom/core'

const MAX_ERROR_LENGTH = 2000

export interface McpOAuthView {
  signedIn: boolean
  clientId: string | null
  scope: string | null
  hasClientSecret: boolean
}

export function mapMcpServer(
  server: McpServerEntry,
  info: McpConnectionInfo,
  placeholders: McpPlaceholderStatus[],
  oauth: McpOAuthView | null,
) {
  const transport = server.kind === 'http'
    ? { kind: 'http' as const, url: server.url, headers: server.headers, command: null, args: [], env: {}, cwd: null }
    : { kind: 'stdio' as const, url: null, headers: {}, command: server.command, args: server.args, env: server.env, cwd: server.cwd ?? null }
  return {
    name: server.name,
    ...transport,
    enabled: server.enabled,
    description: server.description ?? null,
    placeholders,
    oauth,
    state: info.state,
    error: info.error ? info.error.slice(0, MAX_ERROR_LENGTH) : null,
    stderrTail: info.stderrTail ?? null,
    toolCount: info.tools.length,
  }
}

export type McpServerView = ReturnType<typeof mapMcpServer>
