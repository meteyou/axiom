import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { McpClient, StdioTransport } from '@earendil-works/pi-mcp'
import type { McpTransport, Tool as McpTool } from '@earendil-works/pi-mcp'
import { loadMcpServers } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import { getWorkspaceDir } from './workspace.js'

export const MCP_GLOBAL_OWNER = 'global'
export const MCP_DEFAULT_CONNECT_TIMEOUT_MS = 30_000
export const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 60_000
const STDERR_TAIL_CHARS = 4000

/** `global` or a user id. */
export type McpCredentialOwner = string

export type McpConnectionState = 'connecting' | 'connected' | 'disconnected' | 'failed'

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

export interface McpConnectionManagerOptions {
  loadServers?: () => McpServerEntry[]
  /** Builds the transport for a server; tests substitute in-memory transports. */
  createTransport?: (server: McpServerEntry, owner: McpCredentialOwner, onStderr: (chunk: string) => void) => McpTransport
  connectTimeoutMs?: number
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
  pending?: Promise<McpConnection>
  connection?: McpConnection
  closed?: boolean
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

  /** Configured servers, enabled or not. Read once on first use. */
  getServers(): McpServerEntry[] {
    if (!this.servers) {
      const load = this.options.loadServers ?? (() => loadMcpServers({ logger: this.options.logger }))
      this.servers = load()
    }
    return this.servers
  }

  getEnabledServers(): McpServerEntry[] {
    return this.getServers().filter(server => server.enabled)
  }

  /** Connect the `global` connections of enabled servers in the background. Never throws or blocks. */
  warmUp(): void {
    for (const server of this.getEnabledServers()) {
      this.connect(server.name, MCP_GLOBAL_OWNER).catch(err => {
        this.options.logger?.warn?.(`[mcp] ${errorText(err)}`)
      })
    }
  }

  /** The open connection, or a new one. Rejects with {@link McpServerUnavailableError}. */
  connect(serverName: string, owner: McpCredentialOwner = MCP_GLOBAL_OWNER): Promise<McpConnection> {
    if (this.closed) return Promise.reject(new McpServerUnavailableError(serverName, 'Axiom is shutting down'))
    const server = this.getServers().find(entry => entry.name === serverName)
    if (!server) return Promise.reject(new McpServerUnavailableError(serverName, 'not configured'))
    if (!server.enabled) return Promise.reject(new McpServerUnavailableError(serverName, 'disabled'))

    const key = slotKey(serverName, owner)
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { server, owner, state: 'disconnected', stderr: '' }
      this.slots.set(key, slot)
    }
    if (slot.state === 'connected' && slot.connection) return Promise.resolve(slot.connection)
    if (slot.pending) return slot.pending

    const current = slot
    current.state = 'connecting'
    current.error = undefined
    current.stderr = ''
    const pending = this.open(current).then(
      connection => {
        if (current.pending === pending) current.pending = undefined
        return connection
      },
      err => {
        if (current.pending === pending) current.pending = undefined
        current.state = 'failed'
        current.error = errorText(err)
        throw new McpServerUnavailableError(serverName, current.error)
      },
    )
    current.pending = pending
    return pending
  }

  getConnectionInfo(serverName: string, owner: McpCredentialOwner = MCP_GLOBAL_OWNER): McpConnectionInfo {
    const slot = this.slots.get(slotKey(serverName, owner))
    return {
      server: serverName,
      owner,
      state: slot?.state ?? 'disconnected',
      ...(slot?.error ? { error: slot.error } : {}),
      ...(slot?.stderr ? { stderrTail: slot.stderr } : {}),
      ...(slot?.connection?.instructions ? { instructions: slot.connection.instructions } : {}),
      tools: slot?.state === 'connected' ? (slot.connection?.tools ?? []) : [],
    }
  }

  /**
   * Re-read the server list and reconcile: connections of removed, disabled or
   * changed servers are closed, enabled servers are warmed up again.
   */
  async reload(): Promise<void> {
    if (this.closed) return
    const load = this.options.loadServers ?? (() => loadMcpServers({ logger: this.options.logger }))
    const next = load()
    this.servers = next
    const byName = new Map(next.map(server => [server.name, server]))
    const stale: Slot[] = []
    for (const [key, slot] of this.slots) {
      const current = byName.get(slot.server.name)
      if (current?.enabled && JSON.stringify(current) === JSON.stringify(slot.server)) continue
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
    const connection = slot.connection ?? await slot.pending?.catch(() => undefined)
    slot.connection = undefined
    slot.state = 'disconnected'
    await connection?.client.close()
  }

  private async open(slot: Slot): Promise<McpConnection> {
    const { server, owner } = slot
    const workspace = (this.options.resolveWorkspace ?? (() => getWorkspaceDir()))(owner)
    const onStderr = (chunk: string): void => {
      slot.stderr = (slot.stderr + chunk).slice(-STDERR_TAIL_CHARS)
    }
    const transport = this.options.createTransport
      ? this.options.createTransport(server, owner, onStderr)
      : new StdioTransport({
          command: server.command,
          args: server.args,
          env: server.env,
          cwd: server.cwd ? path.resolve(workspace, server.cwd) : workspace,
          stderr: 'pipe',
          onStderr,
        })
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
      const connection: McpConnection = { server, owner, client, tools, requestTimeoutMs, ...(client.instructions ? { instructions: client.instructions } : {}) }
      client.onClose(() => {
        if (slot.connection !== connection) return
        slot.connection = undefined
        slot.state = 'disconnected'
      })
      client.onNotification('notifications/tools/list_changed', () => {
        client.listTools().then(next => {
          connection.tools = next
          for (const listener of this.toolsListeners) listener()
        }).catch(err => this.options.logger?.warn?.(`[mcp] Tool list refresh of "${server.name}" failed: ${errorText(err)}`))
      })
      slot.connection = connection
      slot.state = 'connected'
      return connection
    } catch (err) {
      await client.close().catch(() => {})
      throw err
    }
  }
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
