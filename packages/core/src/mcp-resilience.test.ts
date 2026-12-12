import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StreamableHttpTransport } from '@earendil-works/pi-mcp'
import { createMcpAuthProvider } from '@earendil-works/pi-mcp/oauth'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import type { JsonRpcMessage, McpTransport } from '@earendil-works/pi-mcp'
import { McpConnectionManager } from './mcp-connection-manager.js'
import type { McpCredentialResolution } from './mcp-connection-manager.js'
import { loadMcpServers, parseMcpServers, saveMcpServer } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import {
  McpCredentialUnreadableError,
  loadMcpOAuthState,
  loadMcpOAuthStateJson,
  resolveMcpCredential,
  saveMcpOAuthStateJson,
  setMcpOwnerStoreLookup,
  setMcpPlaceholderValues,
} from './mcp-credential-store.js'
import { createMcpOAuthStore, deleteMcpOAuthState } from './mcp-oauth.js'
import { createMcpScriptToolSource } from './mcp-tools.js'

let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-resilience-'))
})
afterEach(() => {
  vi.unstubAllGlobals()
  setMcpOwnerStoreLookup(null)
  fs.rmSync(root, { recursive: true, force: true })
})

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** In-memory MCP server with a `tools/list` that can be swapped and counted. */
function memoryServer(tools: () => { name: string }[], onList?: () => Promise<void> | void) {
  const remotes: ReturnType<typeof createInMemoryTransportPair>['server'][] = []
  let lists = 0
  const connect = (): McpTransport => {
    const { client, server } = createInMemoryTransportPair()
    remotes.push(server)
    server.onMessage(message => void (async () => {
      const msg = message as { id?: number; method?: string; params?: Record<string, unknown> }
      if (msg.id === undefined) return
      let result: unknown = {}
      if (msg.method === 'initialize') {
        result = { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'f', version: '1' } }
      } else if (msg.method === 'tools/list') {
        lists++
        await onList?.()
        result = { tools: tools().map(tool => ({ ...tool, inputSchema: { type: 'object' } })) }
      } else if (msg.method === 'tools/call') {
        result = { content: [{ type: 'text', text: 'ok' }] }
      }
      await server.send({ jsonrpc: '2.0', id: msg.id, result } as JsonRpcMessage)
    })())
    void server.start()
    return client
  }
  return {
    connect,
    get lists() { return lists },
    notify: () => Promise.all(remotes.map(remote => remote.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' } as JsonRpcMessage))),
  }
}

const complete: McpCredentialResolution = { complete: true, missing: [], values: {} }

describe('server config', () => {
  it('throws on a malformed file instead of reporting no servers; reload keeps the last valid list', async () => {
    const file = path.join(root, 'mcp-servers.json')
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { a: { command: 'x' } } }))
    const manager = new McpConnectionManager({ loadServers: () => loadMcpServers({ configDir: root }) })
    expect(manager.getServers().map(s => s.name)).toEqual(['a'])
    fs.writeFileSync(file, '{ not json')
    expect(() => loadMcpServers({ configDir: root })).toThrow(/Could not read/)
    await expect(manager.reload()).rejects.toThrow(/Could not read/)
    expect(manager.getServers().map(s => s.name)).toEqual(['a'])
    await manager.close()
  })

  it('rejects server names too long for scripts to reach their shortened tool names', () => {
    const warn = vi.fn()
    expect(parseMcpServers({ mcpServers: { ['a'.repeat(48)]: { command: 'x' }, ['b'.repeat(49)]: { command: 'x' } } }, { warn }).map(s => s.name.length)).toEqual([48])
    expect(() => saveMcpServer('c'.repeat(49), { command: 'x', args: [], env: {}, enabled: true }, { configDir: root })).toThrow(/too long/)
  })
})

describe('OAuth state', () => {
  it('matches state stored for the canonical form of the configured URL', () => {
    saveMcpOAuthStateJson('o', JSON.stringify({ serverUrl: 'https://example.com/', tokens: { access_token: 'at' } }), { dir: root })
    expect(loadMcpOAuthState({ name: 'o', url: 'https://example.com' }, { dir: root })?.tokens?.access_token).toBe('at')
  })

  it('sign-out waits for a running refresh, so the refreshed tokens are not saved again', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const origin = 'https://mcp.example.com'
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ['code'],
          token_endpoint_auth_methods_supported: ['none'],
        })
      }
      if (url.pathname === '/token') {
        await gate
        return json({ access_token: 'refreshed', refresh_token: 'rt-2', token_type: 'Bearer', expires_in: 3600 })
      }
      return json({}, 404)
    })
    const server = { name: 'r', url: `${origin}/mcp` }
    const store = { dir: root }
    saveMcpOAuthStateJson('r', JSON.stringify({
      serverUrl: server.url,
      clientInformation: { client_id: 'c', redirect_uris: ['http://127.0.0.1/callback'] },
      tokens: { access_token: 'old', refresh_token: 'rt-1', token_type: 'Bearer' },
      tokensExpireAt: Date.now() - 1000,
    }), store)
    const provider = createMcpAuthProvider({
      serverUrl: server.url,
      store: createMcpOAuthStore(server, 'global', store),
      clientName: 'Axiom',
      settings: () => ({ clientRegistration: 'dcr' }),
      onChallenge: () => {},
    })
    const token = provider.token()
    await vi.waitFor(() => expect(loadMcpOAuthStateJson('r', store)).toBeDefined())
    const signOut = deleteMcpOAuthState('r', 'global', store)
    release()
    await Promise.all([token, signOut, provider.settled()])
    expect(loadMcpOAuthStateJson('r', store)).toBeUndefined()
  })
})

describe('unreadable credentials', () => {
  it('reports an own credential that cannot be decrypted instead of using the shared one', async () => {
    const aliceDir = path.join(root, 'alice')
    const globalDir = path.join(root, 'config')
    setMcpOwnerStoreLookup(id => (id === '2' ? { dir: aliceDir } : null))
    const server: McpServerEntry = { name: 'p', kind: 'stdio', command: 'x', args: [], env: { TOKEN: '${TOKEN}' }, enabled: true, credentialMode: 'per_user_or_shared' }
    setMcpPlaceholderValues('p', { TOKEN: 'shared' }, { dir: globalDir })
    setMcpPlaceholderValues('p', { TOKEN: 'alice' }, { dir: aliceDir })
    const file = path.join(aliceDir, 'mcp-credentials.json')
    const content = JSON.parse(fs.readFileSync(file, 'utf-8'))
    content.servers.p.placeholders.TOKEN = Buffer.from('x'.repeat(48)).toString('base64')
    fs.writeFileSync(file, JSON.stringify(content))

    expect(() => resolveMcpCredential(server, '2', { dir: globalDir })).toThrow(McpCredentialUnreadableError)
    const manager = new McpConnectionManager({
      loadServers: () => [server],
      resolveCredential: (entry, owner) => resolveMcpCredential(entry, owner, { dir: globalDir }),
      createTransport: () => { throw new Error('must not connect') },
    })
    await expect(manager.connect('p', '2')).rejects.toThrow(/cannot be decrypted/)
    expect(manager.getUsableServers('2')).toEqual([])
    await manager.close()
  })
})

describe('connection lifecycle', () => {
  it('reconnects after the HTTP session expired, without retrying the failed call', async () => {
    let expired = false
    let initializes = 0
    let calls = 0
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      if (init?.method === 'DELETE') return new Response(null, { status: 200 })
      const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> }
      if (msg.id === undefined) return new Response(null, { status: 202 })
      if (msg.method === 'initialize') {
        initializes++
        expired = false
        return json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } } }, 200, { 'mcp-session-id': `s${initializes}` })
      }
      if (expired) return new Response('session not found', { status: 404 })
      if (msg.method === 'tools/list') return json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't', inputSchema: { type: 'object' } }] } })
      calls++
      return json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } })
    }
    const server: McpServerEntry = { name: 'h', kind: 'http', url: 'https://h.example.com/mcp', headers: { Authorization: 'Bearer x' }, enabled: true }
    const manager = new McpConnectionManager({
      loadServers: () => [server],
      resolveCredential: () => complete,
      createTransport: () => new StreamableHttpTransport({ url: 'https://h.example.com/mcp', fetch: fetchImpl as typeof fetch }),
    })
    const [tool] = await createMcpScriptToolSource(manager).resolve('mcp__h__t()')
    await tool!.execute('1', {})
    expired = true
    await expect(tool!.execute('2', {})).rejects.toThrow(/session expired/)
    expect(calls).toBe(1)
    await tool!.execute('3', {})
    expect(initializes).toBe(2)
    expect(calls).toBe(2)
    await manager.close()
  })

  it('shows needs_sign_in when an open OAuth connection loses its authorization', async () => {
    let authorized = true
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'GET') return new Response(null, { status: 405 })
      const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> }
      if (msg.id === undefined) return new Response(null, { status: 202 })
      if (!authorized) return new Response('{}', { status: 401 })
      if (msg.method === 'initialize') return json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } } })
      if (msg.method === 'tools/list') return json({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't', inputSchema: { type: 'object' } }] } })
      return json({ jsonrpc: '2.0', id: msg.id, result: { content: [] } })
    }
    const server: McpServerEntry = { name: 'o', kind: 'http', url: 'https://o.example.com/mcp', headers: {}, enabled: true }
    const manager = new McpConnectionManager({
      loadServers: () => [server],
      resolveCredential: () => complete,
      createTransport: () => new StreamableHttpTransport({ url: 'https://o.example.com/mcp', fetch: fetchImpl as typeof fetch }),
    })
    const [tool] = await createMcpScriptToolSource(manager).resolve('mcp__o__t()')
    authorized = false
    await expect(tool!.execute('1', {})).rejects.toThrow()
    expect(manager.getConnectionInfo('o').state).toBe('needs_sign_in')
    await manager.close()
  })

  it('does not reuse a connected slot once its credential is gone', async () => {
    let credential = complete
    const fake = memoryServer(() => [{ name: 't' }])
    const server: McpServerEntry = { name: 's', kind: 'stdio', command: 'x', args: [], env: {}, enabled: true, credentialMode: 'per_user' }
    const manager = new McpConnectionManager({ loadServers: () => [server], resolveCredential: () => credential, createTransport: fake.connect })
    await manager.connect('s', '2')
    credential = { complete: false, missing: [], values: {} }
    await expect(manager.connect('s', '2')).rejects.toThrow(/needs your own/)
    expect(manager.getConnectionInfo('s', '2').state).toBe('needs_credential')
    await manager.close()
  })

  it('refuses a tool hidden after the script resolved it', async () => {
    let server: McpServerEntry = { name: 's', kind: 'stdio', command: 'x', args: [], env: {}, enabled: true }
    const fake = memoryServer(() => [{ name: 't' }])
    const manager = new McpConnectionManager({ loadServers: () => [server], resolveCredential: () => complete, createTransport: fake.connect })
    const [tool] = await createMcpScriptToolSource(manager).resolve('mcp__s__t()')
    server = { ...server, hiddenTools: ['t'] }
    await manager.reload()
    await expect(tool!.execute('1', {})).rejects.toThrow(/hidden/)
    await manager.close()
  })

  it('keeps one tool-list refresh in flight per connection', async () => {
    let release!: () => void
    let gate: Promise<void> | undefined
    let tools = [{ name: 'a' }]
    const fake = memoryServer(() => tools, () => gate)
    const manager = new McpConnectionManager({ loadServers: () => [{ name: 's', kind: 'stdio', command: 'x', args: [], env: {}, enabled: true }], resolveCredential: () => complete, createTransport: fake.connect })
    const connection = await manager.connect('s')
    gate = new Promise(resolve => { release = resolve })
    tools = [{ name: 'b' }]
    await fake.notify()
    await fake.notify()
    await fake.notify()
    await vi.waitFor(() => expect(fake.lists).toBe(2))
    gate = undefined
    release()
    await vi.waitFor(() => expect(fake.lists).toBe(3))
    await vi.waitFor(() => expect(connection.tools.map(t => t.name)).toEqual(['b']))
    await manager.close()
  })

  it('stops waiting for servers once the script is cancelled', async () => {
    const manager = new McpConnectionManager({
      loadServers: () => [{ name: 's', kind: 'stdio', command: 'x', args: [], env: {}, enabled: true }],
      resolveCredential: () => complete,
      createTransport: () => createInMemoryTransportPair().client,
      connectTimeoutMs: 30_000,
    })
    const controller = new AbortController()
    const resolving = createMcpScriptToolSource(manager).resolve('mcp__s__t()', controller.signal)
    controller.abort(new Error('cancelled by user'))
    await expect(resolving).rejects.toThrow('cancelled by user')
    await manager.close()
  })
})
