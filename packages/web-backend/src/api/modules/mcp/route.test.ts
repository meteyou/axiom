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
    createTransport: entry => fakeTransport(entry.kind === "stdio" ? entry.command : entry.headers.Authorization === "Bearer good-token-123" ? "fake" : "broken"),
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

function credentialsFile(): string {
  return path.join(tempDataDir, 'config', 'mcp-credentials.json')
}

beforeEach(async () => {
  fs.rmSync(configFile(), { force: true })
  fs.rmSync(credentialsFile(), { force: true })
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

  it('connects an HTTP server once its header placeholder has a value and never returns the value', async () => {
    const created = await call('POST', '/servers', { name: 'remote', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } })
    expect(created.status).toBe(201)
    expect(created.body.server).toMatchObject({
      kind: 'http',
      url: 'https://example.com/mcp',
      state: 'needs_credential',
      placeholders: [{ name: 'TOKEN', configured: false, maskedValue: '' }],
    })
    expect(created.body.server?.error).toMatch(/TOKEN/)

    const set = await call('PUT', '/servers/remote/credentials', { values: { TOKEN: 'good-token-123' } })
    expect(set.status).toBe(200)
    expect(JSON.stringify(set.body)).not.toContain('good-token-123')
    expect(set.body.server?.placeholders).toEqual([{ name: 'TOKEN', configured: true, maskedValue: expect.not.stringContaining('token') }])
    await waitForState('remote', 'connected')
    expect(JSON.stringify((await call('GET', '/servers')).body)).not.toContain('good-token-123')
    expect(fs.readFileSync(credentialsFile(), 'utf-8')).not.toContain('good-token-123')
    expect(process.env.TOKEN).toBeUndefined()

    const cleared = await call('PUT', '/servers/remote/credentials', { values: { TOKEN: null } })
    expect(cleared.body.server).toMatchObject({ state: 'needs_credential' })
    await expect(manager.connect('remote')).rejects.toThrow(/MCP server "remote" is unavailable: needs credential/)

    expect((await call('PUT', '/servers/remote/credentials', { values: { OTHER: 'x' } })).status).toBe(400)
    expect((await call('PUT', '/servers/remote/credentials', { values: { TOKEN: 'x' } }, userToken)).status).toBe(403)
  })

  it('resolves placeholders in stdio env values', async () => {
    await call('POST', '/servers', { name: 'local', command: 'fake', env: { API_KEY: '${KEY}' } })
    await waitForState('local', 'needs_credential')
    await call('PUT', '/servers/local/credentials', { values: { KEY: 'k' } })
    await waitForState('local', 'connected')
  })

  it('deletes stored credentials with the server and moves them on rename', async () => {
    await call('POST', '/servers', { name: 'remote', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } })
    await call('PUT', '/servers/remote/credentials', { values: { TOKEN: 'good-token-123' } })
    await call('PUT', '/servers/remote', { name: 'remote2', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } })
    await waitForState('remote2', 'connected')
    await call('DELETE', '/servers/remote2')
    expect(JSON.parse(fs.readFileSync(credentialsFile(), 'utf-8')).servers).toEqual({})
  })

  it('tests the form values on a temporary connection without saving', async () => {
    const ok = await call('POST', '/servers/test', { name: 'probe', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' }, credentials: { TOKEN: 'good-token-123' } })
    expect(ok.body).toMatchObject({ ok: true, toolCount: 2 })
    expect(fs.existsSync(configFile())).toBe(false)
    const failed = await call('POST', '/servers/test', { name: 'probe', command: 'broken' })
    expect(failed.body).toMatchObject({ ok: false, error: expect.stringMatching(/ENOENT/) })
    expect((await call('POST', '/servers/test', { name: 'probe', command: 'fake' }, userToken)).status).toBe(403)
  })

  it('stores timeout and hidden tools and lists tools with their hidden flag', async () => {
    await call('POST', '/servers', { name: 'files', command: 'fake', timeout: 5, hiddenTools: ['a'] })
    const entry = await waitForState('files', 'connected')
    expect(entry).toMatchObject({ timeout: 5, hiddenTools: ['a'], toolCount: 1 })
    expect(entry.tools).toEqual([
      expect.objectContaining({ name: 'a', hidden: true }),
      expect.objectContaining({ name: 'b', hidden: false }),
    ])
    expect((await call('POST', '/servers', { name: 'x', command: 'fake', timeout: -1 })).status).toBe(400)
  })

  it('rejects the legacy SSE transport with a hint', async () => {
    for (const body of [{ name: 'old', type: 'sse', url: 'https://example.com/sse' }, { name: 'old', url: 'https://example.com/sse' }]) {
      const res = await call('POST', '/servers', body)
      expect(res.status).toBe(400)
      expect(res.body.error).toMatch(/SSE.*streamable HTTP/)
    }
  })

  it('saves a server and its credentials in one request', async () => {
    const created = await call('POST', '/servers', { name: 'one', command: 'fake', env: { KEY: '${KEY}' }, credentials: { KEY: 'k1' } })
    expect(created.status).toBe(201)
    expect(created.body.server?.placeholders).toEqual([expect.objectContaining({ name: 'KEY', configured: true })])
    await waitForState('one', 'connected')

    const updated = await call('PUT', '/servers/one', { name: 'one', command: 'fake', env: { OTHER: '${OTHER}' }, credentials: { OTHER: 'o1', KEY: null } })
    expect(updated.status).toBe(200)
    expect(updated.body.server?.placeholders).toEqual([expect.objectContaining({ name: 'OTHER', configured: true })])

    const unknown = await call('POST', '/servers', { name: 'two', command: 'fake', credentials: { NOPE: 'x' } })
    expect(unknown.status).toBe(400)
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8')).mcpServers.two).toBeUndefined()
  })

  it('rejects names too long for scripts to call their tools', async () => {
    const res = await call('POST', '/servers', { name: 'n'.repeat(49), command: 'fake' })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/too long/)
  })

  describe('import', () => {
    const snippet = JSON.stringify({
      mcpServers: {
        files: { command: 'fake', env: { TOKEN: '${FILES_TOKEN}', LITERAL: 'abc' }, autoApprove: ['read'] },
        web: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer literal' } },
        broken: { args: ['x'] },
        old: { url: 'https://example.com/sse' },
      },
    })

    it('refuses invalid JSON and a missing mcpServers object', async () => {
      const bad = await call('POST', '/servers/import', { snippet: '{ nope' })
      expect(bad.status).toBe(400)
      expect(bad.body.error).toMatch(/not valid JSON/)
      const missing = await call('POST', '/servers/import', { snippet: '{"servers": {}}' })
      expect(missing.status).toBe(400)
      expect(missing.body.error).toMatch(/"mcpServers" object/)
    })

    it('previews without writing, then creates the valid entries', async () => {
      const preview = await call('POST', '/servers/import', { snippet, dryRun: true })
      expect(preview.status).toBe(200)
      const results = preview.body.results as Record<string, unknown>[]
      expect(results.map(r => [r.name, r.status])).toEqual([['files', 'create'], ['web', 'create'], ['broken', 'invalid'], ['old', 'invalid']])
      expect(results[2]!.error).toMatch(/command is required/)
      expect(results[3]!.error).toMatch(/SSE/)
      expect(fs.existsSync(configFile())).toBe(false)

      const done = await call('POST', '/servers/import', { snippet })
      expect((done.body.results as Record<string, unknown>[])[0]).toMatchObject({ status: 'create', placeholders: ['FILES_TOKEN'] })
      const stored = JSON.parse(fs.readFileSync(configFile(), 'utf-8')).mcpServers
      expect(Object.keys(stored)).toEqual(['files', 'web'])
      expect(stored.files).toMatchObject({ autoApprove: ['read'], env: { TOKEN: '${FILES_TOKEN}', LITERAL: 'abc' } })
      expect(stored.web.headers).toEqual({ Authorization: 'Bearer literal' })
      const list = await call('GET', '/servers')
      const files = list.body.servers!.find(s => s.name === 'files')!
      expect(files.placeholders).toEqual([expect.objectContaining({ name: 'FILES_TOKEN', configured: false })])
    })

    it('reports existing names and replaces them only when confirmed', async () => {
      await call('POST', '/servers', { name: 'files', command: 'other' })
      const first = await call('POST', '/servers/import', { snippet })
      expect((first.body.results as Record<string, unknown>[])[0]).toMatchObject({ name: 'files', status: 'exists' })
      expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8')).mcpServers.files.command).toBe('other')
      const second = await call('POST', '/servers/import', { snippet, replace: ['files'] })
      expect((second.body.results as Record<string, unknown>[])[0]).toMatchObject({ name: 'files', status: 'replace' })
      expect(JSON.parse(fs.readFileSync(configFile(), 'utf-8')).mcpServers.files.command).toBe('fake')
    })

    it('fails the request when the config file cannot be read instead of marking entries invalid', async () => {
      fs.mkdirSync(configFile(), { recursive: true })
      try {
        const res = await call('POST', '/servers/import', { snippet })
        expect(res.status).toBe(500)
      } finally {
        fs.rmSync(configFile(), { recursive: true, force: true })
      }
    })
  })

  describe('own credentials', () => {
    let otherToken: string

    beforeAll(() => {
      db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (3, 'other', 'x', 'user')").run()
      otherToken = generateAccessToken({ userId: 3, username: 'other', role: 'user' })
    })

    beforeEach(() => {
      fs.rmSync(path.join(tempDataDir, 'users'), { recursive: true, force: true })
      fs.rmSync(path.join(tempDataDir, 'config', 'mcp-credentials.own.json'), { force: true })
    })

    async function setup() {
      expect((await call('POST', '/servers', { name: 'personal', command: 'fake', env: { TOKEN: '${TOKEN}' }, credentialMode: 'per_user' })).status).toBe(201)
      await call('POST', '/servers', { name: 'team', command: 'fake', env: { TOKEN: '${TOKEN}' } })
      await call('PUT', '/servers/team/credentials', { values: { TOKEN: 'team-secret-1' } })
      await call('PUT', '/servers/personal/credentials', { values: { TOKEN: 'admin-default-1' } })
      await call('POST', '/servers', { name: 'off', command: 'fake', enabled: false })
    }

    it('stores the credential mode and rejects unknown modes', async () => {
      await setup()
      const list = await call('GET', '/servers')
      expect(list.body.servers!.find(s => s.name === 'personal')!.credentialMode).toBe('per_user')
      expect(list.body.servers!.find(s => s.name === 'team')!.credentialMode).toBe('shared')
      expect((await call('POST', '/servers', { name: 'x', command: 'fake', credentialMode: 'bogus' })).status).toBe(400)
    })

    it('lists visible servers with mode and state for every user', async () => {
      await setup()
      const { status, body } = await call('GET', '/me/servers', undefined, userToken)
      expect(status).toBe(200)
      expect(body.servers!.map(s => s.name)).toEqual(['personal', 'team'])
      const personal = body.servers!.find(s => s.name === 'personal')!
      expect(personal).toMatchObject({ credentialMode: 'per_user', credentialSource: 'none', state: 'needs_credential' })
      expect(personal.placeholders).toEqual([{ name: 'TOKEN', configured: false, maskedValue: '' }])
      expect(personal.error).toMatch(/Settings → MCP/)
      const team = body.servers!.find(s => s.name === 'team')!
      expect(team).toMatchObject({ credentialMode: 'shared', credentialSource: 'shared', placeholders: [] })
      expect(JSON.stringify(body)).not.toMatch(/team-secret|admin-default/)
    })

    it('sets and clears own values, separately per user, and connects with them', async () => {
      await setup()
      const set = await call('PUT', '/me/servers/personal/credentials', { values: { TOKEN: 'user-secret-123' } }, userToken)
      expect(set.status).toBe(200)
      expect(set.body.server).toMatchObject({ credentialSource: 'own', placeholders: [{ name: 'TOKEN', configured: true, maskedValue: expect.any(String) }] })
      expect(JSON.stringify(set.body)).not.toContain('user-secret-123')
      const stored = fs.readFileSync(path.join(tempDataDir, 'users', 'user', 'mcp-credentials.json'), 'utf-8')
      expect(stored).not.toContain('user-secret-123')
      await manager.connect('personal', '2')
      expect(manager.getConnectionInfo('personal', '2')).toMatchObject({ owner: '2', state: 'connected' })

      const other = await call('GET', '/me/servers', undefined, otherToken)
      expect(other.body.servers!.find(s => s.name === 'personal')).toMatchObject({ credentialSource: 'none', placeholders: [{ name: 'TOKEN', configured: false, maskedValue: '' }] })
      const admin = await call('GET', '/servers')
      const adminView = JSON.stringify(admin.body)
      expect(adminView).not.toContain('user-secret')
      expect(adminView).not.toContain(set.body.server!.placeholders && (set.body.server!.placeholders as { maskedValue: string }[])[0]!.maskedValue)

      const cleared = await call('DELETE', '/me/servers/personal/credentials', undefined, userToken)
      expect(cleared.body.server).toMatchObject({ credentialSource: 'none', state: 'needs_credential' })
      expect(manager.getConnectionInfo('personal', '2').state).toBe('needs_credential')
    })

    it('in per_user_or_shared mode uses the own credential when set, else the shared one, and counts own credentials', async () => {
      await setup()
      await call('PUT', '/servers/personal', { name: 'personal', command: 'fake', env: { TOKEN: '${TOKEN}' }, credentialMode: 'per_user_or_shared' })
      const before = await call('GET', '/me/servers', undefined, userToken)
      expect(before.body.servers!.find(s => s.name === 'personal')).toMatchObject({ credentialMode: 'per_user_or_shared', credentialSource: 'shared' })
      const set = await call('PUT', '/me/servers/personal/credentials', { values: { TOKEN: 'own-1' } }, userToken)
      expect(set.body.server).toMatchObject({ credentialSource: 'own' })
      const admin = await call('GET', '/servers')
      expect(admin.body.servers!.find(s => s.name === 'personal')).toMatchObject({ ownCredentialCount: 1 })
      expect(admin.body.servers!.find(s => s.name === 'team')).toMatchObject({ ownCredentialCount: null })
      expect(JSON.stringify(admin.body)).not.toContain('own-1')

      await call('PUT', '/servers/personal', { name: 'personal', command: 'fake', env: { TOKEN: '${TOKEN}' }, credentialMode: 'shared' })
      const shared = await call('GET', '/me/servers', undefined, userToken)
      expect(shared.body.servers!.find(s => s.name === 'personal')).toMatchObject({ credentialSource: 'shared' })
      expect(fs.readFileSync(path.join(tempDataDir, 'users', 'user', 'mcp-credentials.json'), 'utf-8')).not.toContain('personal')

      await call('PUT', '/servers/personal', { name: 'personal', command: 'fake', env: { TOKEN: '${TOKEN}' }, credentialMode: 'per_user_or_shared' })
      const back = await call('GET', '/me/servers', undefined, userToken)
      expect(back.body.servers!.find(s => s.name === 'personal')).toMatchObject({ credentialSource: 'shared' })
      await call('PUT', '/me/servers/personal/credentials', { values: { TOKEN: 'own-2' } }, userToken)
      expect((await call('DELETE', '/servers/personal')).status).toBeLessThan(300)
      expect(fs.readFileSync(path.join(tempDataDir, 'users', 'user', 'mcp-credentials.json'), 'utf-8')).not.toContain('personal')
    })

    it('stores the bootstrap admin\'s own values apart from the defaults', async () => {
      await setup()
      await call('PUT', '/me/servers/personal/credentials', { values: { TOKEN: 'admin-own' } })
      const admin = await call('GET', '/servers')
      expect(admin.body.servers!.find(s => s.name === 'personal')!.placeholders).toEqual([expect.objectContaining({ configured: true })])
      expect(fs.existsSync(path.join(tempDataDir, 'config', 'mcp-credentials.own.json'))).toBe(true)
      const own = await call('GET', '/me/servers')
      expect(own.body.servers!.find(s => s.name === 'personal')!.credentialSource).toBe('own')
    })

    it('refuses own credentials for shared, disabled, unknown servers and unknown placeholders', async () => {
      await setup()
      const shared = await call('PUT', '/me/servers/team/credentials', { values: { TOKEN: 'x' } }, userToken)
      expect(shared.status).toBe(403)
      expect((await call('DELETE', '/me/servers/team/credentials', undefined, userToken)).status).toBe(403)
      expect((await call('PUT', '/me/servers/off/credentials', { values: {} }, userToken)).status).toBe(404)
      expect((await call('PUT', '/me/servers/nope/credentials', { values: {} }, userToken)).status).toBe(404)
      expect((await call('PUT', '/me/servers/personal/credentials', { values: { OTHER: 'x' } }, userToken)).status).toBe(400)
      expect(fs.existsSync(path.join(tempDataDir, 'users', 'user', 'mcp-credentials.json'))).toBe(false)
    })

    it('reports an HTTP server with a header credential and OAuth like the runtime resolves it', async () => {
      await call('POST', '/servers', { name: 'keyed', url: 'https://example.com/mcp', headers: { 'X-API-Key': '${KEY}' }, credentialMode: 'per_user' })
      const before = (await call('GET', '/me/servers', undefined, userToken)).body.servers!.find(s => s.name === 'keyed')!
      expect(before).toMatchObject({ credentialSource: 'none', state: 'needs_credential' })
      const set = await call('PUT', '/me/servers/keyed/credentials', { values: { KEY: 'user-key' } }, userToken)
      expect(set.body.server).toMatchObject({ credentialSource: 'own', oauth: { signedIn: false } })
      expect(set.body.server!.state).not.toBe('needs_sign_in')
    })

    it('keeps admin management closed to users', async () => {
      expect((await call('GET', '/servers', undefined, userToken)).status).toBe(403)
      expect((await call('GET', '/me/servers', undefined, userToken)).status).toBe(200)
    })
  })
})
