import type { McpStdioServerInput } from '@axiom/core'

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string }

export interface McpServerBody extends McpStdioServerInput {
  name: string
}

const SERVER_NAME = /^[A-Za-z0-9_-]+$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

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

  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' }
  }

  return {
    ok: true,
    value: { name, command, args, env, ...(cwd ? { cwd } : {}), enabled: b.enabled !== false },
  }
}

export function parseEnabledBody(body: unknown): ParseResult<boolean> {
  const enabled = toRecord(body).enabled
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
  return { ok: true, value: enabled }
}
