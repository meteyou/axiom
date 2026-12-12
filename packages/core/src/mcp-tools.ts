import {
  createMcpResultSchema,
  createMcpToolName,
  limitMcpContent,
  mcpNamespace,
  normalizeMcpInputSchema,
  toLlmContent,
} from '@earendil-works/pi-mcp'
import type { Tool as McpTool } from '@earendil-works/pi-mcp'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { JsonObject } from '@earendil-works/pi-ai'
import type { TSchema } from 'typebox'
import type { NamespacedAgentTool, ScriptToolSource } from './codemode-tool.js'
import { MCP_GLOBAL_OWNER } from './mcp-connection-manager.js'
import type { McpConnection, McpConnectionManager, McpCredentialOwner } from './mcp-connection-manager.js'
import { isMcpToolHidden } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import type { ToolNamespace } from './tool-search.js'

const DISCOVERY_GLOBALS = /\b(?:searchTools|describeTool|describeNamespace|ALL_TOOLS)\b/

/** Turn one tool of one connection into a script-only agent tool. */
export function createMcpAgentTool(
  manager: McpConnectionManager,
  connection: McpConnection,
  tool: McpTool,
  name: string,
  namespace: ToolNamespace,
): NamespacedAgentTool {
  const serverName = connection.server.name
  const owner = connection.owner
  return {
    name,
    label: tool.title ?? tool.name,
    description: tool.description ?? tool.name,
    parameters: normalizeMcpInputSchema(tool.inputSchema as Record<string, unknown>) as unknown as TSchema,
    outputSchema: createMcpResultSchema(tool.outputSchema as Record<string, unknown> | undefined) as unknown as TSchema,
    namespace,
    async execute(_toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
      const current = await manager.connect(serverName, owner)
      if (isMcpToolHidden(current.server.hiddenTools, tool.name)) {
        throw new Error(`MCP tool "${tool.name}" of server "${serverName}" is hidden`)
      }
      const result = await manager.track(current, () => current.client.callTool(tool.name, (params ?? {}) as Record<string, unknown>, {
        signal,
        timeoutMs: current.requestTimeoutMs,
      }))
      const { _meta: _ignored, ...callResult } = result as typeof result & { _meta?: unknown }
      const { content } = await limitMcpContent(toLlmContent(result))
      return {
        content,
        details: { server: serverName, tool: tool.name },
        structuredContent: callResult as unknown as JsonObject,
        ...(result.isError === true ? { isError: true } : {}),
      }
    },
  }
}

function failingTool(name: string, server: string, reason: string): NamespacedAgentTool {
  const message = `MCP server "${server}" is unavailable: ${reason}`
  return {
    name,
    label: name,
    description: message,
    parameters: { type: 'object', properties: {} } as unknown as TSchema,
    async execute() {
      throw new Error(message)
    },
  }
}

/** `promise`, or a rejection after `ms` or once `signal` aborts; the connection attempt itself keeps running. */
function withDeadline<T>(promise: Promise<T>, ms: number, server: string, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP server "${server}" is unavailable: still connecting after ${ms} ms`)), ms)
    onAbort = () => reject(abortError(signal))
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, deadline]).finally(() => {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  })
}

function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  return reason instanceof Error ? reason : new Error('MCP tool discovery was cancelled')
}

/**
 * Script-only MCP tools for codemode. Before a script runs, waits for the servers
 * it may need: every server when it uses a discovery global, otherwise the servers
 * whose namespace appears in the source.
 */
export function createMcpScriptToolSource(
  manager: McpConnectionManager,
  getOwner: () => McpCredentialOwner = () => MCP_GLOBAL_OWNER,
): ScriptToolSource {
  return {
    async resolve(source: string, signal?: AbortSignal): Promise<NamespacedAgentTool[]> {
      const servers = manager.getEnabledServers()
      if (servers.length === 0) return []
      const usesDiscovery = DISCOVERY_GLOBALS.test(source)
      const needed = servers.filter(server => usesDiscovery || source.includes(mcpNamespace(server.name)))
      const owner = getOwner()
      const settled = await Promise.allSettled(
        needed.map(server => withDeadline(manager.connect(server.name, owner), manager.connectTimeoutMs, server.name, signal)),
      )
      if (signal?.aborted) throw abortError(signal)

      const tools: NamespacedAgentTool[] = []
      const taken = new Set<string>()
      needed.forEach((server, index) => {
        const outcome = settled[index]!
        if (outcome.status === 'fulfilled') {
          tools.push(...adaptConnection(manager, server, outcome.value, taken))
        } else {
          const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
          const prefix = `${mcpNamespace(server.name)}__`
          for (const name of referencedNames(source, prefix)) {
            if (taken.has(name)) continue
            taken.add(name)
            tools.push(failingTool(name, server.name, reason.replace(/^MCP server "[^"]*" is unavailable: /, '')))
          }
        }
      })
      return tools
    },
  }
}

function adaptConnection(
  manager: McpConnectionManager,
  server: McpServerEntry,
  connection: McpConnection,
  taken: Set<string>,
): NamespacedAgentTool[] {
  const namespace: ToolNamespace = {
    name: mcpNamespace(server.name),
    aliases: [server.name],
    ...(server.description ? { description: server.description } : {}),
    ...(connection.instructions ? { instructions: connection.instructions } : {}),
  }
  return connection.tools.filter(tool => !isMcpToolHidden(server.hiddenTools, tool.name)).map(tool => {
    const name = createMcpToolName(server.name, tool.name, candidate => taken.has(candidate))
    taken.add(name)
    return createMcpAgentTool(manager, connection, tool, name, namespace)
  })
}

function referencedNames(source: string, prefix: string): string[] {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [...new Set(source.match(new RegExp(`${escaped}\\w+`, 'g')) ?? [])]
}
