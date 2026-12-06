import {
  MCP_GLOBAL_OWNER,
  McpServerConfigError,
  deleteMcpServer,
  getMcpConnectionManager,
  saveMcpStdioServer,
  setMcpServerEnabled,
} from '@axiom/core'
import type { McpConnectionManager } from '@axiom/core'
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

  function view(name: string): McpServerView {
    const server = connections().getServers().find(entry => entry.name === name)
    if (!server) throw new McpServerNotFoundError(name)
    return mapMcpServer(server, connections().getConnectionInfo(name, MCP_GLOBAL_OWNER))
  }

  return {
    listServers(): McpServerView[] {
      const manager = connections()
      return manager.getServers().map(server => mapMcpServer(server, manager.getConnectionInfo(server.name, MCP_GLOBAL_OWNER)))
    },

    async createServer(body: McpServerBody): Promise<McpServerView> {
      const { name, ...input } = body
      saveMcpStdioServer(name, input)
      await connections().reload()
      return view(name)
    },

    async updateServer(previousName: string, body: McpServerBody): Promise<McpServerView> {
      const { name, ...input } = body
      saveMcpStdioServer(name, input, { previousName })
      await connections().reload()
      return view(name)
    },

    async setEnabled(name: string, enabled: boolean): Promise<McpServerView> {
      setMcpServerEnabled(name, enabled)
      await connections().reload()
      return view(name)
    },

    async deleteServer(name: string): Promise<void> {
      deleteMcpServer(name)
      await connections().reload()
    },
  }
}

export { McpServerConfigError }
