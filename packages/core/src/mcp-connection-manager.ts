import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { McpAuthRequiredError, McpClient, McpHttpError, McpSessionExpiredError, StdioTransport, StreamableHttpTransport } from '@earendil-works/pi-mcp'
import type { AuthProvider, McpTransport, Tool as McpTool } from '@earendil-works/pi-mcp'
import { createMcpAuthProvider, McpOAuthAuthorizationRequiredError } from '@earendil-works/pi-mcp/oauth'
import type { McpAuthProvider, McpOAuthServerStore, OAuthChallenge } from '@earendil-works/pi-mcp/oauth'
import { applyMcpPlaceholders, loadMcpServers, mcpCredentialMode, mcpServerUsesOAuth } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import { MCP_SETTINGS_TAB_HINT, McpCredentialUnreadableError, mcpCredentialStoreForOwner, resolveMcpCredential } from './mcp-credential-store.js'
import { createMcpOAuthStore, MCP_OAUTH_CLIENT_NAME, mcpOAuthSettings } from './mcp-oauth.js'
import { getWorkspaceDir } from './workspace.js'

export const MCP_GLOBAL_OWNER = 'global'
const MCP_DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const MCP_DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000
const STDERR_TAIL_CHARS = 4000
const DEFAULT_CONNECT_RETRY_DELAYS_MS = [1000, 3000]
const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])

/** `global` or a user id. */
export type McpCredentialOwner = string

/** The credential caller of a run: the user's id, or `global` for runs without a user. */
export function mcpCallerFor(user: { id: number } | null | undefined): McpCredentialOwner {
  return user ? String(user.id) : MCP_GLOBAL_OWNER
}

export type McpConnectionState = 'connecting' | 'connected' | 'disconnected' | 'failed' | 'needs_credential' | 'needs_sign_in'

export const MCP_NEEDS_SIGN_IN_TEXT = 'needs sign-in'

export interface McpCredentialResolution {
  /** The owner whose connection is used; defaults to the caller. */
  owner?: McpCredentialOwner
  complete: boolean
  missing: string[]
  values: Record<string, string>
}

export interface McpConnection {
  server: McpServerEntry
  owner: McpCredentialOwner
  client: McpClient
  tools: McpTool[]
  instructions?: string
  requestTimeoutMs: number
}

export interface McpConnectionInfo {
  server: string
  owner: McpCredentialOwner
  state: McpConnectionState
  error?: string
  stderrTail?: string
  instructions?: string
  tools: McpTool[]
}

export type McpTestResult =
  | { ok: true; tools: McpTool[]; instructions?: string }
  | { ok: false; error: string; stderrTail?: string }

export interface McpConnectionManagerOptions {
  loadServers?: () => McpServerEntry[]
  /** Placeholder values for a server; defaults to the credential store. */
  resolveCredential?: (server: McpServerEntry, owner: McpCredentialOwner) => McpCredentialResolution
  /** Waits between connect attempts after a transient HTTP or network error. */
  connectRetryDelaysMs?: number[]
  /** Builds the transport for a server with placeholders filled in; tests substitute in-memory transports. */
  createTransport?: (
    server: McpServerEntry,
    owner: McpCredentialOwner,
    onStderr: (chunk: string) => void,
    authProvider?: AuthProvider,
  ) => McpTransport
  /** OAuth state of an HTTP server without an `Authorization` header; defaults to the owner's credential store. */
  oauthStore?: (server: McpServerEntry, owner: McpCredentialOwner) => McpOAuthServerStore
  connectTimeoutMs?: number
  /** Per-user connections without calls for this long are closed; `global` connections stay open. */
  idleTimeoutMs?: number
  /** Workspace of a credential owner; relative `cwd` values and the reported root resolve against it. */
  resolveWorkspace?: (owner: McpCredentialOwner) => string
  logger?: Pick<typeof console, 'log' | 'warn'>
}

interface Slot {
  server: McpServerEntry
  owner: McpCredentialOwner
  state: McpConnectionState
  error?: string
  stderr: string
  credentialKey?: string
  pending?: Promise<McpConnection>
  connection?: McpConnection
  authProvider?: McpAuthProvider
  challenge?: OAuthChallenge
  closed?: boolean
  activeCalls: number
  idleTimer?: ReturnType<typeof setTimeout>
}

export class McpServerUnavailableError extends Error {
  constructor(readonly server: string, reason: string) {
    super(`MCP server "${server}" is unavailable: ${reason}`)
    this.name = 'McpServerUnavailableError'
  }
}

/**
 * One per process. Connections are keyed by (server, credential owner); they open
 * lazily, reconnect on the next use after a drop, and are all closed on `close()`.
 */
export class McpConnectionManager {
  private servers: McpServerEntry[] | null = null
  private readonly slots = new Map<string, Slot>()
  private readonly toolsListeners = new Set<() => void>()
  private closed = false

  constructor(private readonly options: McpConnectionManagerOptions = {}) {}

  get connectTimeoutMs(): number {
    return this.options.connectTimeoutMs ?? MCP_DEFAULT_CONNECT_TIMEOUT_MS
  }

  /** Configured servers, enabled or not. Read once on first use; an unreadable file means none until a reload succeeds. */
  getServers(): McpServerEntry[] {
    if (!this.servers) {
      try {
        this.servers = this.loadServers()
      } catch (err) {
        this.options.logger?.warn?.(`[mcp] ${errorText(err)}`)
        this.servers = []
      }
    }
    return this.servers
  }

  private loadServers(): McpServerEntry[] {
    return (this.options.loadServers ?? (() => loadMcpServers({ logger: this.options.logger })))()
  }

  getEnabledServers(): McpServerEntry[] {
    return this.getServers().filter(server => server.enabled)
  }

  /** Enabled servers whose credential for the caller (`global` or a user id) is complete. */
  // Called through getMcpConnectionManager(); Fallow does not resolve the call site.
  // fallow-ignore-next-line unused-class-member
  getUsableServers(owner: McpCredentialOwner = MCP_GLOBAL_OWNER): McpServerEntry[] {
    return this.getEnabledServers().filter(server => {
      try {
        return this.resolveCredential(server, owner).complete
      } catch (err) {
        if (!(err instanceof McpCredentialUnreadableError)) throw err
        this.options.logger?.warn?.(`[mcp] ${err.message}`)
        return false
      }
    })
  }

  /**
   * Connect the `global` connections of enabled servers in the background; `per_user`
   * servers have none. Never throws or blocks: one broken server must not stop the others.
   */
  warmUp(): void {
    for (const server of this.getEnabledServers()) {
      if (mcpCredentialMode(server) === 'per_user') continue
      this.connectInBackground(server.name)
    }
  }

  private connectInBackground(serverName: string): void {
    const warn = (err: unknown) => this.options.logger?.warn?.(`[mcp] ${errorText(err)}`)
    try {
      this.connect(serverName, MCP_GLOBAL_OWNER).catch(warn)
    } catch (err) {
      warn(err)
    }
  }

  /** The open connection, or a new one. Rejects with {@link McpServerUnavailableError}. */
  connect(serverName: string, owner: McpCredentialOwner = MCP_GLOBAL_OWNER): Promise<McpConnection> {
    if (this.closed) return Promise.reject(new McpServerUnavailableError(serverName, 'Axiom is shutting down'))
    const server = this.getServers().find(entry => entry.name === serverName)
    if (!server) return Promise.reject(new McpServerUnavailableError(serverName, 'not configured'))
    if (!server.enabled) return Promise.reject(new McpServerUnavailableError(serverName, 'disabled'))

    let credential: McpCredentialResolution
    try {
      credential = this.resolveCredential(server, owner)
    } catch (err) {
      return Promise.reject(err)
    }
    const effectiveOwner = credential.owner ?? owner
    const key = slotKey(serverName, effectiveOwner)
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { server, owner: effectiveOwner, state: 'disconnected', stderr: '', activeCalls: 0 }
      this.slots.set(key, slot)
    }
    if (!credential.complete) return this.rejectIncomplete(key, slot, credential)
    if (slot.state === 'connected' && slot.connection) {
      this.scheduleIdleClose(key, slot)
      return Promise.resolve(slot.connection)
    }
    if (slot.pending) return slot.pending

    const current = slot
    current.credentialKey = credentialKey(credential.values)
    current.state = 'connecting'
    current.error = undefined
    current.stderr = ''
    const pending = this.open(current, applyMcpPlaceholders(server, credential.values)).then(
      connection => {
        if (current.pending === pending) current.pending = undefined
        this.scheduleIdleClose(key, current)
        return connection
      },
      err => {
        if (current.pending === pending) current.pending = undefined
        current.state = isAuthRequired(err) && mcpServerUsesOAuth(server) ? 'needs_sign_in' : 'failed'
        current.error = current.state === 'needs_sign_in' ? MCP_NEEDS_SIGN_IN_TEXT : errorText(err)
        throw new McpServerUnavailableError(serverName, current.error)
      },
    )
    current.pending = pending
    return pending
  }

  /**
   * Run one call on a connection; the connection is not closed for idleness while calls run.
   * A call failing because the session expired or the server rejects the credential closes the
   * connection, so the next call reconnects; the failed call itself is not retried.
   */
  async track<T>(connection: McpConnection, call: () => Promise<T>): Promise<T> {
    const key = slotKey(connection.server.name, connection.owner)
    const slot = this.slots.get(key)
    if (!slot || slot.connection !== connection) return call()
    slot.activeCalls++
    try {
      return await call()
    } catch (err) {
      if (this.slots.get(key) === slot && slot.connection === connection) this.handleCallFailure(key, slot, err)
      throw err
    } finally {
      slot.activeCalls--
      if (this.slots.get(key) === slot) this.scheduleIdleClose(key, slot)
    }
  }

  /** A connection opened with a credential that is gone since is closed, never reused. */
  private rejectIncomplete(key: string, slot: Slot, credential: McpCredentialResolution): Promise<never> {
    let current = slot
    if (slot.connection || slot.pending) {
      this.slots.delete(key)
      this.closeInBackground(slot)
      current = { server: slot.server, owner: slot.owner, state: 'disconnected', stderr: '', activeCalls: 0 }
      this.slots.set(key, current)
    }
    current.credentialKey = credentialKey(credential.values)
    current.state = 'needs_credential'
    current.error = needsCredentialText(current.server, credential.missing)
    return Promise.reject(new McpServerUnavailableError(current.server.name, current.error))
  }

  private handleCallFailure(key: string, slot: Slot, err: unknown): void {
    if (hasCause(err, current => current instanceof McpSessionExpiredError)) {
      this.options.logger?.warn?.(`[mcp] Session of "${slot.server.name}" expired; reconnecting on the next call`)
      this.slots.delete(key)
      this.closeInBackground(slot)
      return
    }
    if (!isAuthRequired(err)) return
    const connection = slot.connection
    slot.connection = undefined
    if (mcpServerUsesOAuth(slot.server)) {
      slot.state = 'needs_sign_in'
      slot.error = MCP_NEEDS_SIGN_IN_TEXT
    } else {
      slot.state = 'failed'
      slot.error = errorText(withHttpStatus(err))
    }
    connection?.client.close().catch(() => {})
  }

  private closeInBackground(slot: Slot): void {
    this.closeSlot(slot).catch(err => this.options.logger?.warn?.(`[mcp] Closing "${slot.server.name}" failed: ${errorText(err)}`))
  }

  private scheduleIdleClose(key: string, slot: Slot): void {
    if (slot.owner === MCP_GLOBAL_OWNER) return
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    const timer = setTimeout(() => {
      if (slot.idleTimer !== timer) return
      slot.idleTimer = undefined
      if (slot.activeCalls > 0 || slot.pending) return
      if (this.slots.get(key) !== slot) return
      this.slots.delete(key)
      this.closeSlot(slot).catch(err => this.options.logger?.warn?.(`[mcp] Closing idle "${slot.server.name}" failed: ${errorText(err)}`))
    }, this.options.idleTimeoutMs ?? MCP_DEFAULT_IDLE_TIMEOUT_MS)
    timer.unref?.()
    slot.idleTimer = timer
  }

  /**
   * Connect `server` once with the given placeholder values on a temporary connection
   * that is closed afterwards; saved servers and their connections are not touched.
   */
  async test(server: McpServerEntry, values: Record<string, string>, owner: McpCredentialOwner = MCP_GLOBAL_OWNER): Promise<McpTestResult> {
    const slot: Slot = { server, owner, state: 'connecting', stderr: '', activeCalls: 0 }
    try {
      const connection = await this.openOnce(slot, applyMcpPlaceholders(server, values), false)
      const result: McpTestResult = { ok: true, tools: connection.tools, ...(connection.instructions ? { instructions: connection.instructions } : {}) }
      await connection.client.close().catch(() => {})
      return result
    } catch (err) {
      const error = isAuthRequired(err) && mcpServerUsesOAuth(server) ? MCP_NEEDS_SIGN_IN_TEXT : errorText(withHttpStatus(err))
      return { ok: false, error, ...(slot.stderr ? { stderrTail: slot.stderr } : {}) }
    } finally {
      await slot.authProvider?.settled()
    }
  }

  /** State of the connection the caller (`global` or a user id) would use. */
  getConnectionInfo(serverName: string, caller: McpCredentialOwner = MCP_GLOBAL_OWNER): McpConnectionInfo {
    const server = this.getServers().find(entry => entry.name === serverName)
    const credential = server?.enabled ? this.resolveCredential(server, caller) : undefined
    const owner = credential?.owner ?? caller
    const slot = this.slots.get(slotKey(serverName, owner))
    let state = slot?.state ?? 'disconnected'
    let error = slot?.error
    if (state === 'disconnected' || state === 'needs_credential') {
      if (server && credential && !credential.complete) {
        state = 'needs_credential'
        error = needsCredentialText(server, credential.missing)
      } else if (state === 'needs_credential') {
        state = 'disconnected'
        error = undefined
      }
    }
    return {
      server: serverName,
      owner,
      state,
      ...(error ? { error } : {}),
      ...(slot?.stderr ? { stderrTail: slot.stderr } : {}),
      ...(slot?.connection?.instructions ? { instructions: slot.connection.instructions } : {}),
      tools: slot?.state === 'connected' ? (slot.connection?.tools ?? []) : [],
    }
  }

  /**
   * Admin view of a `per_user` server, which has no `global` connection: connected with
   * its tool list when any user's connection is open, otherwise disconnected.
   */
  // Called through getMcpConnectionManager(); Fallow does not resolve the call site.
  // fallow-ignore-next-line unused-class-member
  getPerUserConnectionInfo(serverName: string): McpConnectionInfo {
    const connected = [...this.slots.values()].find(slot => slot.server.name === serverName && slot.state === 'connected' && slot.connection)
    return {
      server: serverName,
      owner: MCP_GLOBAL_OWNER,
      state: connected ? 'connected' : 'disconnected',
      ...(connected?.connection?.instructions ? { instructions: connected.connection.instructions } : {}),
      tools: connected?.connection?.tools ?? [],
    }
  }

  /** The last `WWW-Authenticate` challenge of an OAuth server, for a sign-in to use. */
  // Called through getMcpConnectionManager(); Fallow does not resolve the call site.
  // fallow-ignore-next-line unused-class-member
  getSignInChallenge(serverName: string, owner: McpCredentialOwner = MCP_GLOBAL_OWNER): OAuthChallenge | undefined {
    return this.slots.get(slotKey(serverName, owner))?.challenge
  }

  /** Close one connection, for example after a sign-in or sign-out; `global` connections reconnect in the background. */
  // Called through getMcpConnectionManager(); Fallow does not resolve the call site.
  // fallow-ignore-next-line unused-class-member
  async reconnect(serverName: string, owner: McpCredentialOwner = MCP_GLOBAL_OWNER): Promise<void> {
    const key = slotKey(serverName, owner)
    const slot = this.slots.get(key)
    if (slot) {
      this.slots.delete(key)
      await this.closeSlot(slot)
    }
    if (owner === MCP_GLOBAL_OWNER && !this.closed && this.getEnabledServers().some(server => server.name === serverName && mcpCredentialMode(server) !== 'per_user')) {
      this.connectInBackground(serverName)
    }
  }

  /**
   * Re-read the server list and credentials and reconcile: connections of removed,
   * disabled or changed servers, or whose credential changed, are closed; enabled
   * servers are warmed up again.
   */
  async reload(): Promise<void> {
    if (this.closed) return
    const next = this.loadServers()
    this.servers = next
    const byName = new Map(next.map(server => [server.name, server]))
    const stale: Slot[] = []
    for (const [key, slot] of this.slots) {
      const current = byName.get(slot.server.name)
      let credential: McpCredentialResolution | undefined
      try {
        credential = current?.enabled ? this.resolveCredential(current, slot.owner) : undefined
      } catch (err) {
        this.options.logger?.warn?.(`[mcp] Credential of "${slot.server.name}" unreadable, closing its connection: ${errorText(err)}`)
      }
      if (
        current
        && credential
        && credential.complete
        && JSON.stringify(current) === JSON.stringify(slot.server)
        && (credential.owner ?? slot.owner) === slot.owner
        && credentialKey(credential.values) === slot.credentialKey
      ) continue
      this.slots.delete(key)
      stale.push(slot)
    }
    await Promise.allSettled(stale.map(slot => this.closeSlot(slot)))
    this.warmUp()
    for (const listener of this.toolsListeners) listener()
  }

  /** Called after any server's tool list changed. */
  onToolsChanged(listener: () => void): () => void {
    this.toolsListeners.add(listener)
    return () => this.toolsListeners.delete(listener)
  }

  async close(): Promise<void> {
    this.closed = true
    const slots = [...this.slots.values()]
    this.slots.clear()
    await Promise.allSettled(slots.map(slot => this.closeSlot(slot)))
  }

  private async closeSlot(slot: Slot): Promise<void> {
    slot.closed = true
    if (slot.idleTimer) clearTimeout(slot.idleTimer)
    slot.idleTimer = undefined
    const connection = slot.connection ?? await slot.pending?.catch(() => undefined)
    slot.connection = undefined
    slot.state = 'disconnected'
    await connection?.client.close()
    await slot.authProvider?.settled()
  }

  private resolveCredential(server: McpServerEntry, owner: McpCredentialOwner): McpCredentialResolution {
    return (this.options.resolveCredential ?? ((entry, caller) => resolveMcpCredential(entry, caller)))(server, owner)
  }

  private async open(slot: Slot, resolved: McpServerEntry): Promise<McpConnection> {
    const delays = this.options.connectRetryDelaysMs ?? DEFAULT_CONNECT_RETRY_DELAYS_MS
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.openOnce(slot, resolved)
      } catch (err) {
        const delay = delays[attempt]
        if (delay === undefined || !isTransientConnectError(err) || this.closed || slot.closed) throw withHttpStatus(err)
        this.options.logger?.warn?.(`[mcp] Connecting "${slot.server.name}" failed (${errorText(err)}), retrying in ${delay} ms`)
        await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
  }

  private createAuthProvider(slot: Slot, serverUrl: string): McpAuthProvider {
    const { server, owner } = slot
    const store = this.options.oauthStore?.(server, owner) ?? createMcpOAuthStore({ name: server.name, url: serverUrl }, owner, ownerStore(owner))
    return createMcpAuthProvider({
      serverUrl,
      store,
      clientName: MCP_OAUTH_CLIENT_NAME,
      settings: () => (server.kind === 'http' ? mcpOAuthSettings(server) : {}),
      onChallenge: challenge => {
        slot.challenge = challenge
      },
    })
  }

  private async openOnce(slot: Slot, resolved: McpServerEntry, track = true): Promise<McpConnection> {
    const { server, owner } = slot
    const workspace = (this.options.resolveWorkspace ?? (() => getWorkspaceDir()))(owner)
    const onStderr = (chunk: string): void => {
      slot.stderr = (slot.stderr + chunk).slice(-STDERR_TAIL_CHARS)
    }
    const authProvider = mcpServerUsesOAuth(resolved) ? this.createAuthProvider(slot, resolved.url) : undefined
    slot.authProvider = authProvider
    const transport = this.options.createTransport
      ? this.options.createTransport(resolved, owner, onStderr, authProvider)
      : createTransport(resolved, workspace, onStderr, authProvider)
    const requestTimeoutMs = server.timeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS
    const client = new McpClient({
      name: 'Axiom',
      version: '1.0.0',
      requestTimeoutMs,
      connectTimeoutMs: this.connectTimeoutMs,
      roots: [{ uri: pathToFileURL(workspace).href, name: 'workspace' }],
    })

    try {
      await client.connect(transport)
      const tools = await client.listTools()
      if (this.closed) throw new Error('Axiom is shutting down')
      if (slot.closed) throw new Error('the server configuration changed')
      if (!track) return { server, owner, client, tools, requestTimeoutMs, ...(client.instructions ? { instructions: client.instructions } : {}) }
      const connection: McpConnection = { server, owner, client, tools, requestTimeoutMs, ...(client.instructions ? { instructions: client.instructions } : {}) }
      client.onClose(() => {
        if (slot.connection !== connection) return
        slot.connection = undefined
        slot.state = 'disconnected'
      })
      this.watchToolList(slot, connection)
      slot.connection = connection
      slot.state = 'connected'
      return connection
    } catch (err) {
      await client.close().catch(() => {})
      throw err
    }
  }

  /** Re-lists tools on `list_changed`; one request at a time, at most one queued, so an older answer never wins. */
  private watchToolList(slot: Slot, connection: McpConnection): void {
    let refreshing = false
    let refreshAgain = false
    const refresh = (): void => {
      if (refreshing) {
        refreshAgain = true
        return
      }
      refreshing = true
      refreshAgain = false
      connection.client.listTools().then(next => {
        if (slot.connection !== connection) return
        connection.tools = next
        for (const listener of this.toolsListeners) listener()
      }).catch(err => this.options.logger?.warn?.(`[mcp] Tool list refresh of "${connection.server.name}" failed: ${errorText(err)}`))
        .finally(() => {
          refreshing = false
          if (refreshAgain && slot.connection === connection) refresh()
        })
    }
    connection.client.onNotification('notifications/tools/list_changed', refresh)
  }
}

function createTransport(
  server: McpServerEntry,
  workspace: string,
  onStderr: (chunk: string) => void,
  authProvider?: AuthProvider,
): McpTransport {
  if (server.kind === 'http') {
    return new StreamableHttpTransport({ url: server.url, headers: server.headers, ...(authProvider ? { authProvider } : {}) })
  }
  return new StdioTransport({
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: server.cwd ? path.resolve(workspace, server.cwd) : workspace,
    stderr: 'pipe',
    onStderr,
  })
}

function hasCause(err: unknown, match: (current: unknown) => boolean): boolean {
  for (let current = err; current; current = (current as { cause?: unknown }).cause) {
    if (match(current)) return true
  }
  return false
}

function isAuthRequired(err: unknown): boolean {
  return hasCause(err, current => current instanceof McpOAuthAuthorizationRequiredError
    || current instanceof McpAuthRequiredError
    || (current instanceof McpHttpError && current.status === 401))
}

function isTransientConnectError(err: unknown): boolean {
  if (err instanceof McpHttpError) return TRANSIENT_HTTP_STATUSES.has(err.status)
  return err instanceof TypeError
}

function withHttpStatus(err: unknown): unknown {
  if (err instanceof McpHttpError && !err.message.includes(String(err.status))) {
    err.message = `HTTP ${err.status}: ${err.message}`
  }
  return err
}

function ownerStore(owner: McpCredentialOwner) {
  const store = mcpCredentialStoreForOwner(owner)
  if (!store) throw new Error(`no credential store for owner "${owner}"`)
  return store
}

function needsCredentialText(server: McpServerEntry, missing: string[]): string {
  const detail = missing.length > 0 ? ` (no value for ${missing.map(name => '${' + name + '}').join(', ')})` : ''
  if (mcpCredentialMode(server) === 'per_user' && missing.length === 0 && mcpServerUsesOAuth(server)) {
    return `needs your own sign-in; sign in under ${MCP_SETTINGS_TAB_HINT}`
  }
  if (mcpCredentialMode(server) === 'per_user') {
    return `needs your own credential${detail}; set it under ${MCP_SETTINGS_TAB_HINT}`
  }
  if (mcpCredentialMode(server) === 'per_user_or_shared') {
    return `needs credential${detail}; set your own under ${MCP_SETTINGS_TAB_HINT} or ask an admin for the shared one`
  }
  return `needs credential${detail}`
}

function credentialKey(values: Record<string, string>): string {
  const sorted = Object.keys(values).sort().map(name => [name, values[name]])
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex')
}

function slotKey(server: string, owner: McpCredentialOwner): string {
  return `${server}\0${owner}`
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

let processManager: McpConnectionManager | null = null

/** The process-wide manager, created on first use. */
export function getMcpConnectionManager(): McpConnectionManager {
  processManager ??= new McpConnectionManager({ logger: console })
  return processManager
}

export function setMcpConnectionManager(manager: McpConnectionManager | null): void {
  processManager = manager
}
