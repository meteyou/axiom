import fs from 'node:fs'
import path from 'node:path'
import { getConfigDir } from './config.js'
import { decrypt, encrypt, maskApiKey } from './encryption.js'
import { mcpServerPlaceholders } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'

// Kept apart from secrets.json on purpose: general secrets are injected into every
// shell environment, MCP credentials must never be.
export const MCP_CREDENTIALS_FILE = 'mcp-credentials.json'

export interface McpCredentialStoreOptions {
  /** Directory of the credential owner; the config directory for `global`. */
  dir?: string
}

interface CredentialsFile {
  servers: Record<string, { placeholders?: Record<string, string> }>
}

export interface McpPlaceholderStatus {
  name: string
  configured: boolean
  maskedValue: string
}

export interface McpResolvedCredential {
  owner: 'global'
  complete: boolean
  missing: string[]
  values: Record<string, string>
}

function credentialsPath(options: McpCredentialStoreOptions): string {
  return path.join(options.dir ?? getConfigDir(), MCP_CREDENTIALS_FILE)
}

function readFile(options: McpCredentialStoreOptions): CredentialsFile {
  const file = credentialsPath(options)
  if (!fs.existsSync(file)) return { servers: {} }
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<CredentialsFile> | null
  const servers = raw?.servers
  return { servers: servers && typeof servers === 'object' && !Array.isArray(servers) ? { ...servers } : {} }
}

function writeFile(content: CredentialsFile, options: McpCredentialStoreOptions): void {
  const file = credentialsPath(options)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(content, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** Decrypted placeholder values of one server. Values that fail to decrypt are skipped. */
export function loadMcpPlaceholderValues(server: string, options: McpCredentialStoreOptions = {}): Record<string, string> {
  const stored = readFile(options).servers[server]?.placeholders ?? {}
  const values: Record<string, string> = {}
  for (const [name, encrypted] of Object.entries(stored)) {
    try {
      values[name] = decrypt(encrypted)
    } catch {
      console.warn(`[mcp] Failed to decrypt credential "${name}" of server "${server}", skipping`)
    }
  }
  return values
}

/** Sets values; `null` or an empty string clears a value. */
export function setMcpPlaceholderValues(
  server: string,
  values: Record<string, string | null>,
  options: McpCredentialStoreOptions = {},
): void {
  const content = readFile(options)
  const placeholders = { ...(content.servers[server]?.placeholders ?? {}) }
  for (const [name, value] of Object.entries(values)) {
    if (value) placeholders[name] = encrypt(value)
    else delete placeholders[name]
  }
  if (Object.keys(placeholders).length > 0) content.servers[server] = { ...content.servers[server], placeholders }
  else delete content.servers[server]
  writeFile(content, options)
}

export function deleteMcpCredentials(server: string, options: McpCredentialStoreOptions = {}): void {
  const content = readFile(options)
  if (!(server in content.servers)) return
  delete content.servers[server]
  writeFile(content, options)
}

export function renameMcpCredentials(from: string, to: string, options: McpCredentialStoreOptions = {}): void {
  if (from === to) return
  const content = readFile(options)
  const entry = content.servers[from]
  if (!entry) return
  delete content.servers[from]
  content.servers[to] = entry
  writeFile(content, options)
}

/** One entry per placeholder of the server; never contains a value. */
export function getMcpPlaceholderStatus(server: McpServerEntry, options: McpCredentialStoreOptions = {}): McpPlaceholderStatus[] {
  const values = loadMcpPlaceholderValues(server.name, options)
  return mcpServerPlaceholders(server).map(name => {
    const value = values[name]
    return { name, configured: !!value, maskedValue: value ? maskApiKey(value) : '' }
  })
}

/** Which credential applies to a server. Every server is `shared` for now, so the owner is always `global`. */
export function resolveMcpCredential(server: McpServerEntry, options: McpCredentialStoreOptions = {}): McpResolvedCredential {
  const placeholders = mcpServerPlaceholders(server)
  const stored = placeholders.length > 0 ? loadMcpPlaceholderValues(server.name, options) : {}
  const values: Record<string, string> = {}
  const missing: string[] = []
  for (const name of placeholders) {
    if (stored[name]) values[name] = stored[name]!
    else missing.push(name)
  }
  return { owner: 'global', complete: missing.length === 0, missing, values }
}
