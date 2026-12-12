import fs from 'node:fs'
import path from 'node:path'
import { validateMcpServerConfig } from '@earendil-works/pi-mcp'
import { getConfigDir } from './config.js'

export const MCP_CONFIG_FILE = 'mcp-servers.json'

// pi-mcp shortens tool names over 64 characters to their first 55 plus a hash. Scripts only
// reach a server's tools when its `mcp__<name>__` prefix survives that cut: 5 + 48 + 2 = 55.
const MCP_SERVER_NAME_MAX_LENGTH = 48

export function mcpServerNameLengthError(name: string): string | undefined {
  return name.length > MCP_SERVER_NAME_MAX_LENGTH
    ? `Server name "${name}" is too long (at most ${MCP_SERVER_NAME_MAX_LENGTH} characters)`
    : undefined
}

/** URLs as pi-mcp's OAuth provider stores them, so `https://a.example` and `https://a.example/` match. */
export function canonicalMcpUrl(url: string): string {
  try {
    return String(new URL(url))
  } catch {
    return url
  }
}

export const MCP_CREDENTIAL_MODES = ['shared', 'per_user', 'per_user_or_shared'] as const
export type McpCredentialMode = typeof MCP_CREDENTIAL_MODES[number]

export function isMcpCredentialMode(value: unknown): value is McpCredentialMode {
  return typeof value === 'string' && (MCP_CREDENTIAL_MODES as readonly string[]).includes(value)
}

export function mcpCredentialMode(server: { credentialMode?: McpCredentialMode }): McpCredentialMode {
  return server.credentialMode ?? 'shared'
}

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
  hiddenTools?: string[]
  /** Absent means `shared`. */
  credentialMode?: McpCredentialMode
}

/** Pre-registered OAuth client of an HTTP server; its secret lives in the credential store. */
export interface McpOAuthClientConfig {
  clientId?: string
  scope?: string
}

export interface McpHttpServerEntry {
  name: string
  kind: 'http'
  url: string
  headers: Record<string, string>
  oauth?: McpOAuthClientConfig
  enabled: boolean
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number
  description?: string
  hiddenTools?: string[]
  /** Absent means `shared`. */
  credentialMode?: McpCredentialMode
}

export type McpServerEntry = McpStdioServerEntry | McpHttpServerEntry

/**
 * Entries of `hiddenTools` are exact tool names, patterns with `*`, or `!name` to keep
 * one tool visible that a pattern hides. An exact entry wins over any pattern.
 */
export function isMcpToolHidden(hiddenTools: readonly string[] | undefined, toolName: string): boolean {
  if (!hiddenTools?.length) return false
  if (hiddenTools.includes(`!${toolName}`)) return false
  if (hiddenTools.includes(toolName)) return true
  return hiddenTools.some(entry => entry.includes('*') && !entry.startsWith('!') && hiddenPattern(entry).test(toolName))
}

function hiddenPattern(pattern: string): RegExp {
  return new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
}

function hiddenToolsError(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !entry.trim())) {
    return 'hiddenTools must be an array of non-empty strings'
  }
  return undefined
}

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** Placeholder names referenced in `env` (stdio) or `headers` (HTTP) values, in first-use order. */
/** OAuth applies to HTTP servers that configure no `Authorization` header. */
export function mcpServerUsesOAuth(server: McpServerEntry): server is McpHttpServerEntry {
  return server.kind === 'http' && !Object.keys(server.headers).some(key => key.toLowerCase() === 'authorization')
}

function oauthClientConfig(raw: { clientId?: string; scope?: string } | undefined): McpOAuthClientConfig | undefined {
  const clientId = raw?.clientId?.trim()
  const scope = raw?.scope?.trim()
  if (!clientId && !scope) return undefined
  return { ...(clientId ? { clientId } : {}), ...(scope ? { scope } : {}) }
}

export function mcpServerPlaceholders(server: McpServerEntry): string[] {
  const values = Object.values(server.kind === 'stdio' ? server.env : server.headers)
  const names = new Set<string>()
  for (const value of values) {
    for (const match of value.matchAll(PLACEHOLDER)) names.add(match[1]!)
  }
  return [...names]
}

/** Replaces placeholders in `env`/`headers` values; unknown names are left as they are. */
export function applyMcpPlaceholders(server: McpServerEntry, values: Record<string, string>): McpServerEntry {
  const fill = (record: Record<string, string>) => Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, value.replace(PLACEHOLDER, (whole, name: string) => values[name] ?? whole)]),
  )
  return server.kind === 'stdio' ? { ...server, env: fill(server.env) } : { ...server, headers: fill(server.headers) }
}

export interface LoadMcpServersOptions {
  configDir?: string
  logger?: Pick<typeof console, 'warn'>
}

export function getMcpConfigPath(configDir = getConfigDir()): string {
  return path.join(configDir, MCP_CONFIG_FILE)
}

/**
 * Read the `mcpServers` file. Invalid entries are logged and skipped so one bad
 * entry never takes down the others; a missing file means no servers. An unreadable
 * or malformed file throws, so callers keep the last valid configuration.
 */
export function loadMcpServers(options: LoadMcpServersOptions = {}): McpServerEntry[] {
  const logger = options.logger ?? console
  const file = getMcpConfigPath(options.configDir)
  if (!fs.existsSync(file)) return []

  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch (err) {
    throw new Error(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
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
    const lengthError = mcpServerNameLengthError(name)
    if (lengthError) {
      logger.warn(`[mcp] Skipping server "${name}": ${lengthError}`)
      continue
    }
    const namespace = name.replace(/-/g, '_')
    if (namespaces.has(namespace)) {
      logger.warn(`[mcp] Skipping server "${name}": its name clashes with another server`)
      continue
    }
    const { config } = result
    const values = result.kind === 'stdio' ? (result.config.env ?? {}) : (result.config.headers ?? {})
    if (Object.values(values).some(v => v.startsWith('!'))) {
      logger.warn(`[mcp] Skipping server "${name}": "!command" values are not supported`)
      continue
    }
    const hiddenError = hiddenToolsError((value as Record<string, unknown>).hiddenTools)
    if (hiddenError) {
      logger.warn(`[mcp] Skipping server "${name}": ${hiddenError}`)
      continue
    }
    const credentialMode = (value as { credentialMode?: unknown }).credentialMode
    if (credentialMode !== undefined && !isMcpCredentialMode(credentialMode)) {
      logger.warn(`[mcp] Skipping server "${name}": unknown credentialMode "${String(credentialMode)}"`)
      continue
    }
    const hiddenTools = (value as { hiddenTools?: string[] }).hiddenTools
    namespaces.add(namespace)
    const common = {
      enabled: config.enabled !== false,
      ...(config.timeout ? { timeoutMs: Math.round(config.timeout * 1000) } : {}),
      ...(config.description ? { description: config.description } : {}),
      ...(hiddenTools?.length ? { hiddenTools: [...hiddenTools] } : {}),
      ...(credentialMode && credentialMode !== 'shared' ? { credentialMode } : {}),
    }
    if (result.kind === 'http') {
      const oauth = oauthClientConfig(result.config.oauth)
      entries.push({ name, kind: 'http', url: result.config.url, headers: { ...values }, ...(oauth ? { oauth } : {}), ...common })
      continue
    }
    entries.push({
      name,
      kind: 'stdio',
      command: result.config.command,
      args: [...(result.config.args ?? [])],
      env: { ...values },
      ...(result.config.cwd ? { cwd: result.config.cwd } : {}),
      ...common,
    })
  }
  return entries
}

export interface McpStdioServerInput {
  kind?: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
  enabled: boolean
  description?: string
  /** Per-request timeout in milliseconds; `undefined` keeps the stored value, `null` restores the default. */
  timeoutMs?: number | null
  /** `undefined` keeps the stored list. */
  hiddenTools?: string[]
  /** `undefined` keeps the stored mode. */
  credentialMode?: McpCredentialMode
}

export interface McpHttpServerInput {
  kind: 'http'
  url: string
  headers: Record<string, string>
  /** `undefined` keeps the stored client, `null` removes it. */
  oauth?: McpOAuthClientConfig | null
  enabled: boolean
  description?: string
  timeoutMs?: number | null
  hiddenTools?: string[]
  credentialMode?: McpCredentialMode
}

export type McpServerInput = McpStdioServerInput | McpHttpServerInput

function isHttpInput(input: McpServerInput): input is McpHttpServerInput {
  return input.kind === 'http'
}

const TRANSPORT_FIELDS = ['type', 'command', 'args', 'env', 'cwd', 'url', 'headers']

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
 * Create or replace one server. Other entries, top-level fields and fields
 * of the entry this module does not manage are kept. `previousName` renames.
 */
export function saveMcpServer(
  name: string,
  input: McpServerInput,
  options: {
    previousName?: string
    configDir?: string
    /** Fields to keep instead of those of the stored entry, e.g. unknown fields of an imported entry. */
    baseEntry?: Record<string, unknown>
    /** Validate without writing. */
    dryRun?: boolean
  } = {},
): McpServerEntry {
  const lengthError = mcpServerNameLengthError(name)
  if (lengthError) throw new McpServerConfigError(lengthError, 'invalid')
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

  const base = options.baseEntry ?? (previousName !== undefined ? servers[previousName] : undefined)
  const preserved = base && typeof base === 'object' && !Array.isArray(base) ? { ...(base as Record<string, unknown>) } : {}
  for (const field of TRANSPORT_FIELDS) delete preserved[field]
  if (input.description !== undefined) {
    delete preserved.description
    const description = input.description.trim()
    if (description) preserved.description = description
  }
  if (input.timeoutMs !== undefined) {
    delete preserved.timeout
    if (input.timeoutMs !== null) preserved.timeout = input.timeoutMs / 1000
  }
  if (input.hiddenTools !== undefined) {
    delete preserved.hiddenTools
    const hidden = [...new Set(input.hiddenTools.map(entry => entry.trim()).filter(Boolean))]
    if (hidden.length) preserved.hiddenTools = hidden
  }
  if (input.credentialMode !== undefined) {
    delete preserved.credentialMode
    if (input.credentialMode !== 'shared') preserved.credentialMode = input.credentialMode
  }
  if (preserved.credentialMode !== undefined && !isMcpCredentialMode(preserved.credentialMode)) {
    throw new McpServerConfigError(`Unknown credentialMode "${String(preserved.credentialMode)}"`, 'invalid')
  }
  if (isHttpInput(input) && input.oauth !== undefined) {
    delete preserved.oauth
    const oauth = oauthClientConfig(input.oauth ?? undefined)
    if (oauth) preserved.oauth = oauth
  }
  if (!isHttpInput(input)) delete preserved.oauth
  const entry: Record<string, unknown> = isHttpInput(input)
    ? { ...preserved, url: input.url, headers: input.headers, enabled: input.enabled }
    : {
        ...preserved,
        command: input.command,
        args: input.args,
        env: input.env,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        enabled: input.enabled,
      }

  const result = validateMcpServerConfig(name, entry)
  if (result.kind === 'invalid') throw new McpServerConfigError(result.error, 'invalid')
  const hiddenError = hiddenToolsError(entry.hiddenTools)
  if (hiddenError) throw new McpServerConfigError(hiddenError, 'invalid')
  const values = isHttpInput(input) ? input.headers : input.env
  if (Object.values(values).some(v => v.startsWith('!'))) {
    throw new McpServerConfigError('Values starting with "!" are not supported', 'invalid')
  }

  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(servers)) {
    if (key === previousName) next[name] = entry
    else next[key] = value
  }
  if (previousName === undefined) next[name] = entry
  if (!options.dryRun) writeMcpConfigFile({ ...content, mcpServers: next }, options.configDir)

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
