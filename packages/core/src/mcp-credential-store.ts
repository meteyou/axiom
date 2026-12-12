import fs from 'node:fs'
import path from 'node:path'
import { getConfigDir } from './config.js'
import { decrypt, encrypt, maskApiKey } from './encryption.js'
import { canonicalMcpUrl, mcpCredentialMode, mcpServerPlaceholders, mcpServerUsesOAuth } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import type { McpOAuthState } from '@earendil-works/pi-mcp/oauth'

// Kept apart from secrets.json on purpose: general secrets are injected into every
// shell environment, MCP credentials must never be.
export const MCP_CREDENTIALS_FILE = 'mcp-credentials.json'
/** The bootstrap admin has no personal folder; their own credentials sit next to the global ones in a separate file. */
const MCP_OWN_CREDENTIALS_FILE = 'mcp-credentials.own.json'
const MCP_GLOBAL_CREDENTIAL_OWNER = 'global'
export const MCP_SETTINGS_TAB_HINT = 'Settings → MCP'

export interface McpCredentialStoreOptions {
  /** Directory of the credential owner; the config directory for `global`. */
  dir?: string
  fileName?: string
}

type OwnerStoreLookup = (owner: string) => McpCredentialStoreOptions | null
let ownerStoreLookup: OwnerStoreLookup = () => null
type OwnerStoreList = () => Array<{ owner: string; store: McpCredentialStoreOptions }>
let ownerStoreList: OwnerStoreList = () => []

/** Maps a user id to that user's credential store; registered once the database is open. */
export function setMcpOwnerStoreLookup(lookup: OwnerStoreLookup | null): void {
  ownerStoreLookup = lookup ?? (() => null)
}

export function mcpUserCredentialStoreOptions(paths: { userDir: string | null }): McpCredentialStoreOptions {
  return paths.userDir ? { dir: paths.userDir } : { fileName: MCP_OWN_CREDENTIALS_FILE }
}

/** Lists the personal credential stores of all users; registered once the database is open. */
export function setMcpOwnerStoreList(list: OwnerStoreList | null): void {
  ownerStoreList = list ?? (() => [])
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

/** A stored credential exists but cannot be decrypted; it must not be treated as absent. */
export class McpCredentialUnreadableError extends Error {
  constructor(readonly server: string, what: string, options?: { cause?: unknown }) {
    super(`Stored ${what} of MCP server "${server}" cannot be decrypted; set it again under ${MCP_SETTINGS_TAB_HINT}`, options)
    this.name = 'McpCredentialUnreadableError'
  }
}

/** Strict reads throw {@link McpCredentialUnreadableError}; lenient reads log and skip the value. */
function decryptValue(server: string, what: string, encrypted: string, strict: boolean): string | undefined {
  try {
    return decrypt(encrypted)
  } catch (err) {
    if (strict) throw new McpCredentialUnreadableError(server, what, { cause: err })
    console.warn(`[mcp] Failed to decrypt ${what} of server "${server}", skipping`)
    return undefined
  }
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

/** Decrypted placeholder values of one server. Values that fail to decrypt are skipped unless `strict`. */
export function loadMcpPlaceholderValues(server: string, options: McpCredentialStoreOptions = {}, strict = false): Record<string, string> {
  const stored = readFile(options).servers[server]?.placeholders ?? {}
  const values: Record<string, string> = {}
  for (const [name, encrypted] of Object.entries(stored)) {
    const value = decryptValue(server, `credential "${name}"`, encrypted, strict)
    if (value !== undefined) values[name] = value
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

function decryptOptional(server: string, what: string, encrypted: string | undefined, strict = false): string | undefined {
  return encrypted ? decryptValue(server, what, encrypted, strict) : undefined
}

/** The stored OAuth state of a server as JSON, or undefined. */
export function loadMcpOAuthStateJson(server: string, options: McpCredentialStoreOptions = {}, strict = false): string | undefined {
  return decryptOptional(server, 'OAuth state', readFile(options).servers[server]?.oauth, strict)
}

/**
 * The stored OAuth state of a server, or undefined when there is none or it was saved
 * for another URL: the state is keyed by server name, and its tokens must never be
 * sent to a URL the admin changed the entry to.
 */
export function loadMcpOAuthState(
  server: { name: string; url: string },
  options: McpCredentialStoreOptions = {},
  strict = false,
): McpOAuthState | undefined {
  const json = loadMcpOAuthStateJson(server.name, options, strict)
  if (!json) return undefined
  let state: McpOAuthState
  try {
    state = JSON.parse(json) as McpOAuthState
  } catch (err) {
    throw new Error(`Stored OAuth state of MCP server "${server.name}" is not valid JSON: ${(err as Error).message}`, { cause: err })
  }
  return state.serverUrl === canonicalMcpUrl(server.url) ? state : undefined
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

/** Removes a server's credentials from the `global` store and from every user's store. */
export function deleteMcpCredentialsEverywhere(server: string, globalStore: McpCredentialStoreOptions = {}): void {
  deleteMcpCredentials(server, globalStore)
  for (const { store } of ownerStoreList()) deleteMcpCredentials(server, store)
}

/** Moves a server's credentials to its new name in the `global` store and in every user's store. */
export function renameMcpCredentialsEverywhere(from: string, to: string, globalStore: McpCredentialStoreOptions = {}): void {
  renameMcpCredentials(from, to, globalStore)
  for (const { store } of ownerStoreList()) renameMcpCredentials(from, to, store)
}

/** Removes everyone's personal credentials of a server, for example when it switches to `shared`. */
export function deleteMcpPersonalCredentialsEverywhere(server: string): void {
  for (const { store } of ownerStoreList()) deleteMcpCredentials(server, store)
}

/** Removes a server's OAuth state from the `global` store and from every user's store. */
export function deleteMcpOAuthStateEverywhere(server: string, globalStore: McpCredentialStoreOptions = {}): void {
  for (const store of [globalStore, ...ownerStoreList().map(entry => entry.store)]) {
    if (loadMcpOAuthStateJson(server, store) !== undefined) saveMcpOAuthStateJson(server, null, store)
  }
}

/** Removes a user's whole personal MCP credential file. */
export function deleteAllMcpCredentials(options: McpCredentialStoreOptions): void {
  fs.rmSync(credentialsPath(options), { force: true })
}

/** Whether a store holds a complete own credential for the server (all placeholders, or an OAuth sign-in). */
export function hasCompleteMcpCredential(server: McpServerEntry, options: McpCredentialStoreOptions, strict = false): boolean {
  const placeholders = mcpServerPlaceholders(server)
  if (placeholders.length > 0) {
    const stored = loadMcpPlaceholderValues(server.name, options, strict)
    return placeholders.every(name => !!stored[name])
  }
  if (!mcpServerUsesOAuth(server)) return false
  // The OAuth state is saved when a sign-in starts; only tokens make it a usable credential.
  return !!loadMcpOAuthState(server, options, strict)?.tokens?.access_token
}

/** How many users have set a complete own credential for the server; never reveals values. */
export function countMcpOwnCredentials(server: McpServerEntry): number {
  return ownerStoreList().filter(({ store }) => hasCompleteMcpCredential(server, store)).length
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
 * unavailable without a user; `per_user_or_shared` the caller's own credential
 * when complete, else `global`. A server without placeholders and OAuth is always `global`.
 * Throws {@link McpCredentialUnreadableError} when the caller's own credential cannot be
 * decrypted, so a run never silently switches to the shared account.
 */
export function resolveMcpCredential(
  server: McpServerEntry,
  caller: string = MCP_GLOBAL_CREDENTIAL_OWNER,
  globalStore: McpCredentialStoreOptions = {},
): McpResolvedCredential {
  const placeholders = mcpServerPlaceholders(server)
  const mode = mcpCredentialMode(server)
  const hasCredential = placeholders.length > 0 || mcpServerUsesOAuth(server)
  const store = caller === MCP_GLOBAL_CREDENTIAL_OWNER ? null : ownerStoreLookup(caller)
  const own = (): McpResolvedCredential => {
    const stored = store && placeholders.length > 0 ? loadMcpPlaceholderValues(server.name, store, true) : {}
    const { values, missing } = collect(placeholders, stored)
    const complete = store !== null && (placeholders.length > 0 ? missing.length === 0 : hasCompleteMcpCredential(server, store, true))
    return { owner: caller, complete, missing: store ? missing : placeholders, values }
  }
  if (hasCredential && mode === 'per_user') return own()
  if (hasCredential && mode === 'per_user_or_shared' && store && hasCompleteMcpCredential(server, store, true)) return own()
  const stored = placeholders.length > 0 ? loadMcpPlaceholderValues(server.name, globalStore) : {}
  const { values, missing } = collect(placeholders, stored)
  return { owner: MCP_GLOBAL_CREDENTIAL_OWNER, complete: missing.length === 0, missing, values }
}
