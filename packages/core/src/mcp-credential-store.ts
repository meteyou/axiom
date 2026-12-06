import fs from 'node:fs'
import path from 'node:path'
import { getConfigDir } from './config.js'
import { decrypt, encrypt, maskApiKey } from './encryption.js'
import { mcpCredentialMode, mcpServerPlaceholders, mcpServerUsesOAuth } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'

// Kept apart from secrets.json on purpose: general secrets are injected into every
// shell environment, MCP credentials must never be.
export const MCP_CREDENTIALS_FILE = 'mcp-credentials.json'
/** The bootstrap admin has no personal folder; their own credentials sit next to the global ones in a separate file. */
export const MCP_OWN_CREDENTIALS_FILE = 'mcp-credentials.own.json'
export const MCP_GLOBAL_CREDENTIAL_OWNER = 'global'
export const MCP_SETTINGS_TAB_HINT = 'Settings → MCP'

export interface McpCredentialStoreOptions {
  /** Directory of the credential owner; the config directory for `global`. */
  dir?: string
  fileName?: string
}

type OwnerStoreLookup = (owner: string) => McpCredentialStoreOptions | null
let ownerStoreLookup: OwnerStoreLookup = () => null

/** Maps a user id to that user's credential store; registered once the database is open. */
export function setMcpOwnerStoreLookup(lookup: OwnerStoreLookup | null): void {
  ownerStoreLookup = lookup ?? (() => null)
}

export function mcpUserCredentialStoreOptions(paths: { userDir: string | null }): McpCredentialStoreOptions {
  return paths.userDir ? { dir: paths.userDir } : { fileName: MCP_OWN_CREDENTIALS_FILE }
}

/** Store of a credential owner, or null for an unknown user. */
export function mcpCredentialStoreForOwner(owner: string): McpCredentialStoreOptions | null {
  return owner === MCP_GLOBAL_CREDENTIAL_OWNER ? {} : ownerStoreLookup(owner)
}

interface ServerCredentials {
  placeholders?: Record<string, string>
  /** Encrypted JSON of the pi-mcp OAuth state (client, tokens, pending sign-in). */
  oauth?: string
  /** Encrypted secret of a pre-registered OAuth client; only stored for `global`. */
  oauthClientSecret?: string
}

interface CredentialsFile {
  servers: Record<string, ServerCredentials>
}

export interface McpPlaceholderStatus {
  name: string
  configured: boolean
  maskedValue: string
}

export interface McpResolvedCredential {
  /** `global` or the user id whose credential applies. */
  owner: string
  complete: boolean
  missing: string[]
  values: Record<string, string>
}

function credentialsPath(options: McpCredentialStoreOptions): string {
  return path.join(options.dir ?? getConfigDir(), options.fileName ?? MCP_CREDENTIALS_FILE)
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
  updateServer(content, server, { placeholders: Object.keys(placeholders).length > 0 ? placeholders : undefined })
  writeFile(content, options)
}

function updateServer(content: CredentialsFile, server: string, patch: Partial<ServerCredentials>): void {
  const next: ServerCredentials = { ...content.servers[server], ...patch }
  for (const key of Object.keys(next) as (keyof ServerCredentials)[]) {
    if (next[key] === undefined) delete next[key]
  }
  if (Object.keys(next).length > 0) content.servers[server] = next
  else delete content.servers[server]
}

function decryptOptional(server: string, what: string, encrypted: string | undefined): string | undefined {
  if (!encrypted) return undefined
  try {
    return decrypt(encrypted)
  } catch {
    console.warn(`[mcp] Failed to decrypt ${what} of server "${server}", skipping`)
    return undefined
  }
}

/** The stored OAuth state of a server as JSON, or undefined. */
export function loadMcpOAuthStateJson(server: string, options: McpCredentialStoreOptions = {}): string | undefined {
  return decryptOptional(server, 'OAuth state', readFile(options).servers[server]?.oauth)
}

/** `null` deletes the OAuth state (sign-out). */
export function saveMcpOAuthStateJson(server: string, json: string | null, options: McpCredentialStoreOptions = {}): void {
  const content = readFile(options)
  updateServer(content, server, { oauth: json ? encrypt(json) : undefined })
  writeFile(content, options)
}

export function loadMcpOAuthClientSecret(server: string, options: McpCredentialStoreOptions = {}): string | undefined {
  return decryptOptional(server, 'OAuth client secret', readFile(options).servers[server]?.oauthClientSecret)
}

/** `null` or "" clears the secret. */
export function setMcpOAuthClientSecret(server: string, secret: string | null, options: McpCredentialStoreOptions = {}): void {
  const content = readFile(options)
  updateServer(content, server, { oauthClientSecret: secret ? encrypt(secret) : undefined })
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

function collect(placeholders: string[], stored: Record<string, string>) {
  const values: Record<string, string> = {}
  const missing: string[] = []
  for (const name of placeholders) {
    if (stored[name]) values[name] = stored[name]!
    else missing.push(name)
  }
  return { values, missing }
}

/**
 * Which credential applies to a server for a caller (`global` or a user id):
 * `shared` uses `global`; `per_user` only the caller's own credential, so it is
 * unavailable without a user. A server without placeholders and OAuth is always `global`.
 */
export function resolveMcpCredential(
  server: McpServerEntry,
  caller: string = MCP_GLOBAL_CREDENTIAL_OWNER,
  globalStore: McpCredentialStoreOptions = {},
): McpResolvedCredential {
  const placeholders = mcpServerPlaceholders(server)
  const personal = mcpCredentialMode(server) === 'per_user' && (placeholders.length > 0 || mcpServerUsesOAuth(server))
  if (!personal) {
    const stored = placeholders.length > 0 ? loadMcpPlaceholderValues(server.name, globalStore) : {}
    const { values, missing } = collect(placeholders, stored)
    return { owner: MCP_GLOBAL_CREDENTIAL_OWNER, complete: missing.length === 0, missing, values }
  }
  const store = caller === MCP_GLOBAL_CREDENTIAL_OWNER ? null : ownerStoreLookup(caller)
  const stored = store && placeholders.length > 0 ? loadMcpPlaceholderValues(server.name, store) : {}
  const { values, missing } = collect(placeholders, stored)
  return { owner: caller, complete: store !== null && missing.length === 0, missing: store ? missing : placeholders, values }
}
