import { MCP_CREDENTIAL_MODES, MCP_SERVER_DESCRIPTION_MAX_CHARS, isMcpCredentialMode, mcpServerNameLengthError, type McpServerInput } from '@axiom/core'

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

export type McpServerBody = McpServerInput & {
  name: string
  /** `undefined` keeps the stored secret, `null` clears it. */
  oauthClientSecret?: string | null
}

const SERVER_NAME = /^[A-Za-z0-9_-]+$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

const SSE_HINT = 'The legacy SSE transport is not supported; try the streamable HTTP endpoint of the server (often the same URL ending in /mcp instead of /sse)'

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function parseMcpServerBody(body: unknown): ParseResult<McpServerBody> {
  const b = toRecord(body)
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!name) return { ok: false, error: 'name is required' }
  if (!SERVER_NAME.test(name)) {
    return { ok: false, error: `Invalid server name "${name}": use letters, digits, "_" and "-"` }
  }
  const lengthError = mcpServerNameLengthError(name)
  if (lengthError) return { ok: false, error: lengthError }
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' }
  }
  const enabled = b.enabled !== false

  if (b.description !== undefined && b.description !== null && typeof b.description !== 'string') {
    return { ok: false, error: 'description must be a string' }
  }
  const description = b.description === undefined ? undefined : typeof b.description === 'string' ? b.description.trim() : ''
  if (description && description.length > MCP_SERVER_DESCRIPTION_MAX_CHARS) {
    return { ok: false, error: `description must be at most ${MCP_SERVER_DESCRIPTION_MAX_CHARS} characters` }
  }

  let timeoutMs: number | null | undefined
  if (b.timeout === null) timeoutMs = null
  else if (b.timeout !== undefined) {
    if (typeof b.timeout !== 'number' || !Number.isFinite(b.timeout) || b.timeout <= 0) {
      return { ok: false, error: 'timeout must be a positive number of seconds' }
    }
    timeoutMs = Math.round(b.timeout * 1000)
  }
  let hiddenTools: string[] | undefined
  if (b.hiddenTools !== undefined && b.hiddenTools !== null) {
    if (!Array.isArray(b.hiddenTools) || b.hiddenTools.some(entry => typeof entry !== 'string')) {
      return { ok: false, error: 'hiddenTools must be an array of strings' }
    }
    hiddenTools = (b.hiddenTools as string[]).map(entry => entry.trim()).filter(Boolean)
  }
  if (b.credentialMode !== undefined && b.credentialMode !== null && !isMcpCredentialMode(b.credentialMode)) {
    return { ok: false, error: `credentialMode must be one of ${MCP_CREDENTIAL_MODES.map(mode => `"${mode}"`).join(', ')}` }
  }
  const extra = {
    ...(isMcpCredentialMode(b.credentialMode) ? { credentialMode: b.credentialMode } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(hiddenTools !== undefined ? { hiddenTools } : {}),
  }

  if (b.type === 'sse' || b.kind === 'sse') return { ok: false, error: SSE_HINT }
  const parsed = b.kind === 'http' || (b.kind === undefined && b.url !== undefined)
    ? parseHttpServer(name, b, enabled)
    : b.kind !== undefined && b.kind !== 'stdio'
      ? { ok: false as const, error: 'kind must be "stdio" or "http"' }
      : parseStdioServer(name, b, enabled)
  return parsed.ok ? { ok: true, value: { ...parsed.value, ...extra } } : parsed
}

function parseHttpServer(name: string, b: Record<string, unknown>, enabled: boolean): ParseResult<McpServerBody> {
  const url = typeof b.url === 'string' ? b.url.trim() : ''
  if (!url) return { ok: false, error: 'url is required' }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, error: `Invalid URL "${url}"` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'url must start with http:// or https://' }
  }
  if (/\/sse\/?$/.test(parsed.pathname)) return { ok: false, error: SSE_HINT }

  const headers: Record<string, string> = {}
  if (b.headers !== undefined) {
    if (!b.headers || typeof b.headers !== 'object' || Array.isArray(b.headers)) {
      return { ok: false, error: 'headers must be an object of strings' }
    }
    for (const [key, value] of Object.entries(b.headers)) {
      if (!HEADER_NAME.test(key)) return { ok: false, error: `Invalid header name "${key}"` }
      if (typeof value !== 'string') return { ok: false, error: `Header "${key}" must be a string` }
      if (value.startsWith('!')) return { ok: false, error: `Header "${key}": values starting with "!" are not supported` }
      headers[key] = value
    }
  }
  if (b.oauth === undefined) return { ok: true, value: { name, kind: 'http', url, headers, enabled } }
  if (b.oauth === null) return { ok: true, value: { name, kind: 'http', url, headers, oauth: null, oauthClientSecret: null, enabled } }
  if (typeof b.oauth !== 'object' || Array.isArray(b.oauth)) return { ok: false, error: 'oauth must be an object' }
  const oauth = b.oauth as Record<string, unknown>
  for (const field of ['clientId', 'scope'] as const) {
    if (oauth[field] !== undefined && oauth[field] !== null && typeof oauth[field] !== 'string') {
      return { ok: false, error: `oauth.${field} must be a string` }
    }
  }
  if (oauth.clientSecret !== undefined && oauth.clientSecret !== null && typeof oauth.clientSecret !== 'string') {
    return { ok: false, error: 'oauth.clientSecret must be a string' }
  }
  const clientId = typeof oauth.clientId === 'string' ? oauth.clientId.trim() : ''
  const scope = typeof oauth.scope === 'string' ? oauth.scope.trim() : ''
  const clientSecret = !clientId ? null : oauth.clientSecret === undefined ? undefined : (oauth.clientSecret as string | null) || null
  return {
    ok: true,
    value: {
      name,
      kind: 'http',
      url,
      headers,
      oauth: clientId || scope ? { ...(clientId ? { clientId } : {}), ...(scope ? { scope } : {}) } : null,
      ...(clientSecret !== undefined ? { oauthClientSecret: clientSecret } : {}),
      enabled,
    },
  }
}

function parseStdioServer(name: string, b: Record<string, unknown>, enabled: boolean): ParseResult<McpServerBody> {
  const command = typeof b.command === 'string' ? b.command.trim() : ''
  if (!command) return { ok: false, error: 'command is required' }

  const args: string[] = []
  if (b.args !== undefined) {
    if (!Array.isArray(b.args) || b.args.some(arg => typeof arg !== 'string')) {
      return { ok: false, error: 'args must be an array of strings' }
    }
    args.push(...b.args as string[])
  }

  const env: Record<string, string> = {}
  if (b.env !== undefined) {
    if (!b.env || typeof b.env !== 'object' || Array.isArray(b.env)) {
      return { ok: false, error: 'env must be an object of strings' }
    }
    for (const [key, value] of Object.entries(b.env)) {
      if (!ENV_NAME.test(key)) return { ok: false, error: `Invalid environment variable name "${key}"` }
      if (typeof value !== 'string') return { ok: false, error: `Environment variable "${key}" must be a string` }
      if (value.startsWith('!')) return { ok: false, error: `Environment variable "${key}": values starting with "!" are not supported` }
      env[key] = value
    }
  }

  if (b.cwd !== undefined && b.cwd !== null && typeof b.cwd !== 'string') {
    return { ok: false, error: 'cwd must be a string' }
  }
  const cwd = typeof b.cwd === 'string' ? b.cwd.trim() : ''

  return {
    ok: true,
    value: { name, kind: 'stdio', command, args, env, ...(cwd ? { cwd } : {}), enabled },
  }
}

export interface McpTestBody {
  server: McpServerBody
  /** The stored server whose saved credentials fill placeholders not entered in the form. */
  previousName?: string
  credentials: Record<string, string | null>
}

export interface McpServerSaveBody {
  server: McpServerBody
  /** Placeholder values saved together with the server; null or "" clears a value. */
  credentials: Record<string, string | null>
}

function parseOptionalCredentials(b: Record<string, unknown>): ParseResult<Record<string, string | null>> {
  return b.credentials === undefined || b.credentials === null ? { ok: true, value: {} } : parseCredentialBody({ values: b.credentials })
}

/** A server body plus optional `credentials`, written in one step so the server never starts with stale values. */
export function parseMcpServerSaveBody(body: unknown): ParseResult<McpServerSaveBody> {
  const b = toRecord(body)
  const server = parseMcpServerBody(b)
  if (!server.ok) return server
  const credentials = parseOptionalCredentials(b)
  if (!credentials.ok) return credentials
  return { ok: true, value: { server: server.value, credentials: credentials.value } }
}

/** A server body plus `credentials` (entered placeholder values) and `previousName`. */
export function parseMcpTestBody(body: unknown): ParseResult<McpTestBody> {
  const b = toRecord(body)
  const server = parseMcpServerBody(b)
  if (!server.ok) return server
  if (b.previousName !== undefined && b.previousName !== null && typeof b.previousName !== 'string') {
    return { ok: false, error: 'previousName must be a string' }
  }
  const credentials = parseOptionalCredentials(b)
  if (!credentials.ok) return credentials
  return {
    ok: true,
    value: {
      server: server.value,
      ...(typeof b.previousName === 'string' && b.previousName ? { previousName: b.previousName } : {}),
      credentials: credentials.value,
    },
  }
}

export function parseEnabledBody(body: unknown): ParseResult<boolean> {
  const enabled = toRecord(body).enabled
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
  return { ok: true, value: enabled }
}

/** `{ values: { NAME: "value" | null } }`; null or "" clears a value. */
export function parseCredentialBody(body: unknown): ParseResult<Record<string, string | null>> {
  const values = toRecord(body).values
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, error: 'values must be an object' }
  }
  const result: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(values)) {
    if (!ENV_NAME.test(key)) return { ok: false, error: `Invalid placeholder name "${key}"` }
    if (value !== null && typeof value !== 'string') return { ok: false, error: `Value of "${key}" must be a string or null` }
    result[key] = value === '' ? null : value
  }
  return { ok: true, value: result }
}

export function parseSignInCompleteBody(body: unknown): ParseResult<{ loginId: string; redirectUrl: string }> {
  const b = toRecord(body)
  const loginId = typeof b.loginId === 'string' ? b.loginId.trim() : ''
  const redirectUrl = typeof b.redirectUrl === 'string' ? b.redirectUrl.trim() : ''
  if (!loginId) return { ok: false, error: 'loginId is required' }
  if (!redirectUrl) return { ok: false, error: 'redirectUrl is required' }
  return { ok: true, value: { loginId, redirectUrl } }
}

export interface McpImportBody {
  entries: Record<string, unknown>
  /** Names of existing servers the admin confirmed to replace. */
  replace: string[]
  dryRun: boolean
}

/** `{ snippet, replace?, dryRun? }`; the snippet is JSON text or an object with an `mcpServers` object. */
export function parseMcpImportBody(body: unknown): ParseResult<McpImportBody> {
  const b = toRecord(body)
  let snippet = b.snippet
  if (typeof snippet === 'string') {
    try {
      snippet = JSON.parse(snippet)
    } catch (err) {
      return { ok: false, error: `The snippet is not valid JSON: ${(err as Error).message}` }
    }
  }
  const servers = (snippet && typeof snippet === 'object' && !Array.isArray(snippet))
    ? (snippet as Record<string, unknown>).mcpServers
    : undefined
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return { ok: false, error: 'The snippet must contain an "mcpServers" object, e.g. { "mcpServers": { "name": { "command": "..." } } }' }
  }
  if (b.replace !== undefined && (!Array.isArray(b.replace) || b.replace.some(name => typeof name !== 'string'))) {
    return { ok: false, error: 'replace must be an array of server names' }
  }
  return {
    ok: true,
    value: { entries: servers as Record<string, unknown>, replace: (b.replace as string[] | undefined) ?? [], dryRun: b.dryRun === true },
  }
}
