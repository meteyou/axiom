import type { McpServerInput } from '@axiom/core'

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

export type McpServerBody = McpServerInput & { name: string }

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
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' }
  }
  const enabled = b.enabled !== false

  if (b.type === 'sse' || b.kind === 'sse') return { ok: false, error: SSE_HINT }
  if (b.kind === 'http' || (b.kind === undefined && b.url !== undefined)) return parseHttpServer(name, b, enabled)
  if (b.kind !== undefined && b.kind !== 'stdio') return { ok: false, error: 'kind must be "stdio" or "http"' }
  return parseStdioServer(name, b, enabled)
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
  return { ok: true, value: { name, kind: 'http', url, headers, enabled } }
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
