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

export interface McpStdioServerInput {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  enabled: boolean
}

export class McpServerConfigError extends Error {
  constructor(message: string, readonly code: 'invalid' | 'conflict' | 'not_found') {
    super(message)
    this.name = 'McpServerConfigError'
  }
}

function readMcpConfigFile(configDir?: string): Record<string, unknown> {
  const file = getMcpConfigPath(configDir)
  if (!fs.existsSync(file)) return {}
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpServerConfigError(`${MCP_CONFIG_FILE} must contain a JSON object`, 'invalid')
  }
  return raw as Record<string, unknown>
}

function writeMcpConfigFile(content: Record<string, unknown>, configDir?: string): void {
  const file = getMcpConfigPath(configDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(content, null, 2) + '\n', 'utf-8')
  fs.renameSync(tmp, file)
}

function serversOf(content: Record<string, unknown>): Record<string, unknown> {
  const servers = content.mcpServers
  if (servers === undefined) return {}
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new McpServerConfigError('"mcpServers" must be an object', 'invalid')
  }
  return servers as Record<string, unknown>
}

/**
 * Create or replace one stdio server. Other entries, top-level fields and fields
 * of the entry this module does not manage are kept. `previousName` renames.
 */
export function saveMcpStdioServer(
  name: string,
  input: McpStdioServerInput,
  options: { previousName?: string; configDir?: string } = {},
): McpServerEntry {
  const content = readMcpConfigFile(options.configDir)
  const servers = { ...serversOf(content) }
  const previousName = options.previousName
  if (previousName !== undefined && !(previousName in servers)) {
    throw new McpServerConfigError(`MCP server "${previousName}" not found`, 'not_found')
  }

  const namespace = name.replace(/-/g, '_')
  for (const existing of Object.keys(servers)) {
    if (existing === previousName) continue
    if (existing === name) throw new McpServerConfigError(`An MCP server named "${name}" already exists`, 'conflict')
    if (existing.replace(/-/g, '_') === namespace) {
      throw new McpServerConfigError(
        `Server name "${name}" clashes with "${existing}": names may not differ only in "-" and "_"`,
        'conflict',
      )
    }
  }

  const base = previousName !== undefined ? servers[previousName] : undefined
  const preserved = base && typeof base === 'object' && !Array.isArray(base) ? { ...(base as Record<string, unknown>) } : {}
  delete preserved.cwd
  const entry: Record<string, unknown> = {
    ...preserved,
    command: input.command,
    args: input.args,
    env: input.env,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    enabled: input.enabled,
  }

  const result = validateMcpServerConfig(name, entry)
  if (result.kind === 'invalid') throw new McpServerConfigError(result.error, 'invalid')
  if (Object.values(input.env).some(v => v.startsWith('!'))) {
    throw new McpServerConfigError('Environment values starting with "!" are not supported', 'invalid')
  }

  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(servers)) {
    if (key === previousName) next[name] = entry
    else next[key] = value
  }
  if (previousName === undefined) next[name] = entry
  writeMcpConfigFile({ ...content, mcpServers: next }, options.configDir)

  const parsed = parseMcpServers({ mcpServers: { [name]: entry } })[0]
  if (!parsed) throw new McpServerConfigError(`MCP server "${name}" is invalid`, 'invalid')
  return parsed
}

export function setMcpServerEnabled(name: string, enabled: boolean, options: { configDir?: string } = {}): void {
  const content = readMcpConfigFile(options.configDir)
  const servers = serversOf(content)
  const entry = servers[name]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new McpServerConfigError(`MCP server "${name}" not found`, 'not_found')
  }
  writeMcpConfigFile({ ...content, mcpServers: { ...servers, [name]: { ...entry, enabled } } }, options.configDir)
}

export function deleteMcpServer(name: string, options: { configDir?: string } = {}): void {
  const content = readMcpConfigFile(options.configDir)
  const servers = { ...serversOf(content) }
  if (!(name in servers)) throw new McpServerConfigError(`MCP server "${name}" not found`, 'not_found')
  delete servers[name]
  writeMcpConfigFile({ ...content, mcpServers: servers }, options.configDir)
}
