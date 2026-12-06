import {
  MCP_GLOBAL_OWNER,
  McpServerConfigError,
  deleteMcpCredentials,
  deleteMcpServer,
  getMcpConnectionManager,
  getMcpPlaceholderStatus,
  mcpServerPlaceholders,
  renameMcpCredentials,
  saveMcpServer,
  setMcpPlaceholderValues,
  setMcpServerEnabled,
} from '@axiom/core'
import type { McpConnectionManager, McpServerEntry } from '@axiom/core'
import { mapMcpServer } from './mapper.js'
import type { McpServerView } from './mapper.js'
import type { McpServerBody } from './schema.js'

export interface McpServiceOptions {
  connections?: McpConnectionManager
}

export class McpServerNotFoundError extends Error {
  constructor(name: string) {
    super(`MCP server "${name}" not found`)
  }
}

export function createMcpService(options: McpServiceOptions = {}) {
  const connections = () => options.connections ?? getMcpConnectionManager()

  function toView(server: McpServerEntry): McpServerView {
    return mapMcpServer(server, connections().getConnectionInfo(server.name, MCP_GLOBAL_OWNER), getMcpPlaceholderStatus(server))
  }

  function find(name: string): McpServerEntry {
    const server = connections().getServers().find(entry => entry.name === name)
    if (!server) throw new McpServerNotFoundError(name)
    return server
  }

  return {
    listServers(): McpServerView[] {
      return connections().getServers().map(toView)
    },

    async createServer(body: McpServerBody): Promise<McpServerView> {
      const { name, ...input } = body
      saveMcpServer(name, input)
      await connections().reload()
      return toView(find(name))
    },

    async updateServer(previousName: string, body: McpServerBody): Promise<McpServerView> {
      const { name, ...input } = body
      saveMcpServer(name, input, { previousName })
      renameMcpCredentials(previousName, name)
      await connections().reload()
      return toView(find(name))
    },

    async setEnabled(name: string, enabled: boolean): Promise<McpServerView> {
      setMcpServerEnabled(name, enabled)
      await connections().reload()
      return toView(find(name))
    },

    async deleteServer(name: string): Promise<void> {
      deleteMcpServer(name)
      deleteMcpCredentials(name)
      await connections().reload()
    },

    async setCredentials(name: string, values: Record<string, string | null>): Promise<McpServerView> {
      const server = find(name)
      const known = new Set(mcpServerPlaceholders(server))
      const unknown = Object.keys(values).find(key => values[key] !== null && !known.has(key))
      if (unknown) throw new McpServerConfigError(`Server "${name}" has no placeholder \${${unknown}}`, 'invalid')
      setMcpPlaceholderValues(name, values)
      await connections().reload()
      return toView(find(name))
    },
  }
}

export { McpServerConfigError }
