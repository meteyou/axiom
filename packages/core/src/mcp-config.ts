import fs from 'node:fs'
import path from 'node:path'
import { validateMcpServerConfig } from '@earendil-works/pi-mcp'
import { getConfigDir } from './config.js'

export const MCP_CONFIG_FILE = 'mcp-servers.json'

export interface McpStdioServerEntry {
  name: string
  kind: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  enabled: boolean
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number
  description?: string
}

export type McpServerEntry = McpStdioServerEntry

export interface LoadMcpServersOptions {
  configDir?: string
  logger?: Pick<typeof console, 'warn'>
}

export function getMcpConfigPath(configDir = getConfigDir()): string {
  return path.join(configDir, MCP_CONFIG_FILE)
}

/**
 * Read the `mcpServers` file. Invalid entries are logged and skipped so one bad
 * entry never takes down the others; a missing file means no servers.
 */
export function loadMcpServers(options: LoadMcpServersOptions = {}): McpServerEntry[] {
  const logger = options.logger ?? console
  const file = getMcpConfigPath(options.configDir)
  if (!fs.existsSync(file)) return []

  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch (err) {
    logger.warn(`[mcp] Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
  return parseMcpServers(raw, logger)
}

export function parseMcpServers(raw: unknown, logger: Pick<typeof console, 'warn'> = console): McpServerEntry[] {
  const servers = (raw as { mcpServers?: unknown } | null)?.mcpServers
  if (servers === undefined) return []
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    logger.warn('[mcp] "mcpServers" must be an object; no MCP servers loaded')
    return []
  }

  const entries: McpServerEntry[] = []
  const namespaces = new Set<string>()
  for (const [name, value] of Object.entries(servers)) {
    const result = validateMcpServerConfig(name, value)
    if (result.kind === 'invalid') {
      logger.warn(`[mcp] Skipping server "${name}": ${result.error}`)
      continue
    }
    if (result.kind !== 'stdio') {
      logger.warn(`[mcp] Skipping server "${name}": only stdio servers are supported`)
      continue
    }
    const namespace = name.replace(/-/g, '_')
    if (namespaces.has(namespace)) {
      logger.warn(`[mcp] Skipping server "${name}": its name clashes with another server`)
      continue
    }
    const env = result.config.env ?? {}
    if (Object.values(env).some(v => v.startsWith('!'))) {
      logger.warn(`[mcp] Skipping server "${name}": "!command" values are not supported`)
      continue
    }
    namespaces.add(namespace)
    const { config } = result
    entries.push({
      name,
      kind: 'stdio',
      command: config.command,
      args: [...(config.args ?? [])],
      env: { ...env },
      ...(config.cwd ? { cwd: config.cwd } : {}),
      enabled: config.enabled !== false,
      ...(config.timeout ? { timeoutMs: Math.round(config.timeout * 1000) } : {}),
      ...(config.description ? { description: config.description } : {}),
    })
  }
  return entries
}
