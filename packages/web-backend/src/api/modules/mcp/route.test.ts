import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import type { JsonRpcMessage } from '@earendil-works/pi-mcp'
import type { Database } from '@axiom/core'
import { McpConnectionManager, initDatabase } from '@axiom/core'
import { createApp } from '../../../app.js'
import { generateAccessToken } from '../../../auth.js'

let db: Database
let server: http.Server
let baseUrl: string
let adminToken: string
let userToken: string
let staleAdminToken: string
let tempDataDir: string
let previousDataDir: string | undefined
let manager: McpConnectionManager

function fakeTransport(command: string) {
  const { client, server: end } = createInMemoryTransportPair()
  if (command === 'broken') {
    client.start = async () => { throw new Error('spawn broken ENOENT') }
    return client
  }
  end.onMessage(message => {
    const msg = message as { id?: number; method?: string; params?: Record<string, unknown> }
    if (msg.id === undefined || !msg.method) return
    const result = msg.method === 'initialize'
      ? { protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
      : msg.method === 'tools/list'
        ? { tools: [{ name: 'a', inputSchema: { type: 'object' } }, { name: 'b', inputSchema: { type: 'object' } }] }
        : {}
    void end.send({ jsonrpc: '2.0', id: msg.id, result } as JsonRpcMessage)
  })
  void end.start()
  return client
}

beforeAll(async () => {
  previousDataDir = process.env.DATA_DIR
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-route-'))
  process.env.DATA_DIR = tempDataDir

  db = initDatabase(':memory:')
  manager = new McpConnectionManager({
    createTransport: entry => fakeTransport(entry.command),
    resolveWorkspace: () => tempDataDir,
    connectTimeoutMs: 1000,
  })
  server = http.createServer(createApp({ db, mcpConnections: manager }))
  await new Promise<void>((resolve) => server.listen(0, resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (2, 'user', 'x', 'user')").run()
  adminToken = generateAccessToken({ userId: 1, username: 'admin', role: 'admin' })
  userToken = generateAccessToken({ userId: 2, username: 'user', role: 'user' })
  staleAdminToken = generateAccessToken({ userId: 2, username: 'user', role: 'admin' })
})

afterAll(async () => {
  await manager.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(tempDataDir, { recursive: true, force: true })
})

function configFile(): string {
  return path.join(tempDataDir, 'config', 'mcp-servers.json')
}

beforeEach(async () => {
  fs.rmSync(configFile(), { force: true })
  await manager.reload()
})

async function call(method: string, url: string, body?: unknown, token = adminToken) {
  const res = await fetch(`${baseUrl}/api/mcp${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() as { error?: string; server?: Record<string, unknown>; servers?: Record<string, unknown>[] } & Record<string, unknown> }
}

async function waitForState(name: string, state: string) {
  for (let i = 0; i < 50; i++) {
    const { body } = await call('GET', '/servers')
    const entry = body.servers?.find(s => s.name === name)
    if (entry?.state === state) return entry
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`${name} never reached ${state}`)
}

describe('MCP routes', () => {
  it('refuses non-admins, reading the role from the database', async () => {
    for (const token of [userToken, staleAdminToken]) {
      expect((await call('GET', '/servers', undefined, token)).status).toBe(403)
      expect((await call('POST', '/servers', { name: 'x', command: 'fake' }, token)).status).toBe(403)
      expect((await call('PUT', '/servers/x', { name: 'x', command: 'fake' }, token)).status).toBe(403)
      expect((await call('PUT', '/servers/x/enabled', { enabled: false }, token)).status).toBe(403)
      expect((await call('DELETE', '/servers/x', undefined, token)).status).toBe(403)
    }
    expect(fs.existsSync(configFile())).toBe(false)
    const res = await fetch(`${baseUrl}/api/mcp/servers`)
    expect(res.status).toBe(401)
  })

  it('creates a server and connects it without a restart', async () => {
    const created = await call('POST', '/servers', { name: 'files', command: 'fake', args: ['-y'], env: { TOKEN: 'abc' }, cwd: 'sub' })
    expect(created.status).toBe(201)
    expect(created.body.server).toMatchObject({ name: 'files', command: 'fake', args: ['-y'], env: { TOKEN: 'abc' }, cwd: 'sub', enabled: true })
    const connected = await waitForState('files', 'connected')
    expect(connected.toolCount).toBe(2)
  })

  it('shows failed state with the error text', async () => {
    await call('POST', '/servers', { name: 'bad', command: 'broken' })
    const failed = await waitForState('bad', 'failed')
    expect(failed.error).toMatch(/ENOENT/)
  })

  it('rejects invalid names, clashing names and a missing command', async () => {
    await call('POST', '/servers', { name: 'my-srv', command: 'fake' })
    const invalid = await call('POST', '/servers', { name: 'bad name', command: 'fake' })
    expect(invalid.status).toBe(400)
    expect(invalid.body.error).toMatch(/Invalid server name "bad name"/)
    const clash = await call('POST', '/servers', { name: 'my_srv', command: 'fake' })
    expect(clash.status).toBe(409)
    expect(clash.body.error).toMatch(/clashes with "my-srv".*"-" and "_"/)
    const duplicate = await call('POST', '/servers', { name: 'my-srv', command: 'fake' })
    expect(duplicate.status).toBe(409)
    const missing = await call('POST', '/servers', { name: 'other' })
    expect(missing.status).toBe(400)
    expect(missing.body.error).toBe('command is required')
  })

  it('updates one server, reconnects it and keeps other entries and unknown fields', async () => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true })
    fs.writeFileSync(configFile(), JSON.stringify({
      custom: { keep: true },
      mcpServers: { one: { command: 'fake', timeout: 5, note: 'x' }, two: { command: 'fake', extra: 1 } },
    }))
    await manager.reload()
    await waitForState('one', 'connected')

    const updated = await call('PUT', '/servers/one', { name: 'one-renamed', command: 'fake', args: ['--new'] })
    expect(updated.status).toBe(200)
    expect(updated.body.server?.name).toBe('one-renamed')
    await waitForState('one-renamed', 'connected')

    const raw = JSON.parse(fs.readFileSync(configFile(), 'utf-8'))
    expect(raw.custom).toEqual({ keep: true })
    expect(raw.mcpServers.two).toEqual({ command: 'fake', extra: 1 })
    expect(raw.mcpServers['one-renamed']).toMatchObject({ command: 'fake', args: ['--new'], timeout: 5, note: 'x' })
    expect(raw.mcpServers.one).toBeUndefined()

    expect((await call('PUT', '/servers/missing', { name: 'missing', command: 'fake' })).status).toBe(404)
  })

  it('disables, enables and deletes a server', async () => {
    await call('POST', '/servers', { name: 'srv', command: 'fake' })
    await waitForState('srv', 'connected')

    const disabled = await call('PUT', '/servers/srv/enabled', { enabled: false })
    expect(disabled.body.server).toMatchObject({ enabled: false, state: 'disconnected', toolCount: 0 })
    expect(manager.getEnabledServers().map(s => s.name)).not.toContain('srv')

    await call('PUT', '/servers/srv/enabled', { enabled: true })
    await waitForState('srv', 'connected')

    expect((await call('DELETE', '/servers/srv')).status).toBe(200)
    expect(manager.getConnectionInfo('srv').state).toBe('disconnected')
    expect((await call('GET', '/servers')).body.servers).toEqual([])
    expect((await call('DELETE', '/servers/srv')).status).toBe(404)
  })
})
