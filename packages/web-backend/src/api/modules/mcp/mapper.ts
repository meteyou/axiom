import { isMcpToolHidden, mcpCredentialMode } from '@axiom/core'
import type { McpConnectionInfo, McpPlaceholderStatus, McpServerEntry } from '@axiom/core'

type McpTool = McpConnectionInfo['tools'][number]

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
  ownCredentialCount: number | null = null,
) {
  const transport = server.kind === 'http'
    ? { kind: 'http' as const, url: server.url, headers: server.headers, command: null, args: [], env: {}, cwd: null }
    : { kind: 'stdio' as const, url: null, headers: {}, command: server.command, args: server.args, env: server.env, cwd: server.cwd ?? null }
  return {
    name: server.name,
    ...transport,
    enabled: server.enabled,
    description: server.description ?? null,
    credentialMode: mcpCredentialMode(server),
    placeholders,
    ownCredentialCount,
    oauth,
    state: info.state,
    error: info.error ? info.error.slice(0, MAX_ERROR_LENGTH) : null,
    stderrTail: info.stderrTail ?? null,
    instructions: info.instructions ?? null,
    timeout: server.timeoutMs !== undefined ? server.timeoutMs / 1000 : null,
    hiddenTools: server.hiddenTools ?? [],
    toolCount: info.tools.filter(tool => !isMcpToolHidden(server.hiddenTools, tool.name)).length,
    tools: info.tools.map(tool => mapMcpTool(tool, server.hiddenTools)),
  }
}

export function mapMcpTool(tool: McpTool, hiddenTools: string[] | undefined) {
  const a = tool.annotations ?? {}
  return {
    name: tool.name,
    title: tool.title ?? a.title ?? null,
    description: tool.description ?? null,
    annotations: {
      readOnly: a.readOnlyHint ?? null,
      destructive: a.destructiveHint ?? null,
      idempotent: a.idempotentHint ?? null,
      openWorld: a.openWorldHint ?? null,
    },
    hidden: isMcpToolHidden(hiddenTools, tool.name),
  }
}

export type McpServerView = ReturnType<typeof mapMcpServer>

export type McpCredentialSource = 'own' | 'shared' | 'none'

/** A server as one user sees it; `placeholders` are only the user's own values, never the shared ones. */
export function mapMcpUserServer(
  server: McpServerEntry,
  info: McpConnectionInfo,
  placeholders: McpPlaceholderStatus[],
  credentialSource: McpCredentialSource,
  /** The user's own OAuth sign-in; null when the server offers none. */
  oauth: { signedIn: boolean } | null,
) {
  return {
    name: server.name,
    kind: server.kind,
    description: server.description ?? null,
    credentialMode: mcpCredentialMode(server),
    credentialSource,
    placeholders,
    oauth,
    state: info.state,
    error: info.error ? info.error.slice(0, MAX_ERROR_LENGTH) : null,
    toolCount: info.tools.filter(tool => !isMcpToolHidden(server.hiddenTools, tool.name)).length,
  }
}

export type McpUserServerView = ReturnType<typeof mapMcpUserServer>
