import type { McpConnectionInfo, McpServerEntry } from '@axiom/core'

const MAX_ERROR_LENGTH = 2000

export function mapMcpServer(server: McpServerEntry, info: McpConnectionInfo) {
  return {
    name: server.name,
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: server.cwd ?? null,
    enabled: server.enabled,
    description: server.description ?? null,
    state: info.state,
    error: info.error ? info.error.slice(0, MAX_ERROR_LENGTH) : null,
    stderrTail: info.stderrTail ?? null,
    toolCount: info.tools.length,
  }
}

export type McpServerView = ReturnType<typeof mapMcpServer>
