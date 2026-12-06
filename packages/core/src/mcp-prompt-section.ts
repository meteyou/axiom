import { mcpNamespace } from '@earendil-works/pi-mcp'
import { getMcpConnectionManager, type McpCredentialOwner } from './mcp-connection-manager.js'

export const MCP_SERVER_DESCRIPTION_MAX_CHARS = 250
export const MCP_SERVERS_SECTION_MAX_CHARS = 4096

export interface McpServerPromptEntry {
  name: string
  description?: string
}

const HEADER = `<mcp_servers>
MCP servers you can use. Their tools are not declared to you directly: call them inside a \`codemode\` script as \`await tools.<namespace>__<tool>(args)\`. Use \`searchTools(query, { namespace })\` in a script to find a server's tools and \`describeTool(name)\` for a tool's parameters. Each line below is a server namespace with its description.
`
const FOOTER = '</mcp_servers>'

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`
}

function overflowLine(count: number): string {
  return `- … and ${count} more MCP server${count === 1 ? '' : 's'} not listed here; find them with \`searchTools()\`.`
}

/** The `<mcp_servers>` block, or null without servers. Bounded per server and in total. */
export function buildMcpServersSection(servers: readonly McpServerPromptEntry[]): string | null {
  if (servers.length === 0) return null
  const lines = servers.map((server) => {
    const namespace = mcpNamespace(server.name)
    const description = server.description ? truncate(server.description, MCP_SERVER_DESCRIPTION_MAX_CHARS) : ''
    return description ? `- ${namespace}: ${description}` : `- ${namespace}`
  })

  const fixed = HEADER.length + FOOTER.length
  const kept: string[] = []
  let used = fixed
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const remaining = lines.length - i - 1
    const reserve = remaining > 0 ? overflowLine(lines.length).length + 1 : 0
    if (used + line.length + 1 + reserve > MCP_SERVERS_SECTION_MAX_CHARS) break
    kept.push(line)
    used += line.length + 1
  }
  const omitted = lines.length - kept.length
  if (omitted > 0) kept.push(overflowLine(omitted))
  return `${HEADER}${kept.join('\n')}\n${FOOTER}`
}

/** Servers usable by `owner`; a broken config file yields an empty list rather than a failed prompt build. */
export function listMcpServersForPrompt(owner?: McpCredentialOwner): McpServerPromptEntry[] {
  try {
    return getMcpConnectionManager().getUsableServers(owner).map(server => ({
      name: server.name,
      ...(server.description ? { description: server.description } : {}),
    }))
  } catch {
    return []
  }
}
