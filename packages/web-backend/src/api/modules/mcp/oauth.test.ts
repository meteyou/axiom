import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Database } from '@axiom/core'
import { McpConnectionManager, initDatabase } from '@axiom/core'
import { createApp } from '../../../app.js'
import { generateAccessToken } from '../../../auth.js'

/** A fake MCP server that is also its own OAuth authorization server. */
class FakeOAuthServer {
  server!: http.Server
  base = ''
  accessTokens = new Set<string>()
  refreshTokens = new Set<string>()
  codes = new Map<string, { clientId: string; redirectUri: string; scope: string | null }>()
  registrations: Record<string, unknown>[] = []
  authorizeRequests: URLSearchParams[] = []
  tokenRequests: { params: URLSearchParams; authorization: string | undefined }[] = []
  refreshCount = 0
  private counter = 0

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => { void this.handle(req, res) })
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`
  }

  stop(): Promise<void> {
    this.server.closeAllConnections()
    return new Promise(resolve => this.server.close(() => resolve()))
  }

  reset(): void {
    this.accessTokens.clear()
    this.refreshTokens.clear()
    this.codes.clear()
    this.registrations = []
    this.authorizeRequests = []
    this.tokenRequests = []
    this.refreshCount = 0
  }

  /** What the authorization server answers the browser: the redirect target with `code` and `state`. */
  async authorize(authUrl: string): Promise<URL> {
    const res = await fetch(authUrl, { redirect: 'manual' })
    expect(res.status).toBe(302)
    return new URL(res.headers.get('location')!)
  }

  private issueTokens(res: http.ServerResponse, scope: string | null): void {
    const n = ++this.counter
    this.accessTokens.add(`at-${n}`)
    this.refreshTokens.add(`rt-${n}`)
    json(res, 200, { access_token: `at-${n}`, refresh_token: `rt-${n}`, token_type: 'Bearer', expires_in: 3600, ...(scope ? { scope } : {}) })
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.base)
    const body = await readBody(req)

    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      const resourcePath = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/'
      return json(res, 200, { resource: `${this.base}${resourcePath}`, authorization_servers: [this.base] })
    }
    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer: this.base,
        authorization_endpoint: `${this.base}/authorize`,
        token_endpoint: `${this.base}/token`,
        registration_endpoint: `${this.base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
      })
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const metadata = JSON.parse(body) as Record<string, unknown>
      this.registrations.push(metadata)
      return json(res, 201, { ...metadata, client_id: `dyn-${this.registrations.length}`, token_endpoint_auth_method: 'none' })
    }
    if (url.pathname === '/authorize') {
      this.authorizeRequests.push(url.searchParams)
      const code = `code-${++this.counter}`
      const redirectUri = url.searchParams.get('redirect_uri')!
      this.codes.set(code, { clientId: url.searchParams.get('client_id')!, redirectUri, scope: url.searchParams.get('scope') })
      const target = new URL(redirectUri)
      target.searchParams.set('code', code)
      target.searchParams.set('state', url.searchParams.get('state')!)
      res.writeHead(302, { location: target.href }).end()
      return
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const params = new URLSearchParams(body)
      this.tokenRequests.push({ params, authorization: req.headers.authorization })
      if (params.get('grant_type') === 'authorization_code') {
        const code = this.codes.get(params.get('code') ?? '')
        if (!code || code.redirectUri !== params.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' })
        this.codes.delete(params.get('code')!)
        return this.issueTokens(res, code.scope)
      }
      if (params.get('grant_type') === 'refresh_token') {
        const token = params.get('refresh_token') ?? ''
        if (!this.refreshTokens.delete(token)) return json(res, 400, { error: 'invalid_grant' })
        this.refreshCount++
        await new Promise(r => setTimeout(r, 30))
        return this.issueTokens(res, null)
      }
      return json(res, 400, { error: 'unsupported_grant_type' })
    }
    if (url.pathname === '/mcp') {
      const token = req.headers.authorization?.replace(/^Bearer /, '')
      if (!token || !this.accessTokens.has(token)) {
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${this.base}/.well-known/oauth-protected-resource/mcp"`,
          'content-type': 'application/json',
        }).end('{"error":"unauthorized"}')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      const msg = JSON.parse(body) as { id?: number; method: string; params?: Record<string, unknown> }
      if (msg.id === undefined) {
        res.writeHead(202).end()
        return
      }
      const result = msg.method === 'initialize'
        ? { protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
        : msg.method === 'tools/list'
          ? { tools: [{ name: 'search', inputSchema: { type: 'object' } }] }
          : {}
      return json(res, 200, { jsonrpc: '2.0', id: msg.id, result })
    }
    res.writeHead(404).end()
  }
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => resolve(data))
  })
}

let db: Database
let server: http.Server
let baseUrl: string
let adminToken: string
let userToken: string
let tempDataDir: string
let previousDataDir: string | undefined
let manager: McpConnectionManager
const fake = new FakeOAuthServer()

beforeAll(async () => {
  previousDataDir = process.env.DATA_DIR
  tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-oauth-'))
  process.env.DATA_DIR = tempDataDir
  await fake.start()

  db = initDatabase(':memory:')
  manager = new McpConnectionManager({ resolveWorkspace: () => tempDataDir, connectTimeoutMs: 2000, connectRetryDelaysMs: [] })
  server = http.createServer(createApp({ db, mcpConnections: manager }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (2, 'user', 'x', 'user')").run()
  adminToken = generateAccessToken({ userId: 1, username: 'admin', role: 'admin' })
  userToken = generateAccessToken({ userId: 2, username: 'user', role: 'user' })
})

afterAll(async () => {
  await manager.close()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await fake.stop()
  if (previousDataDir === undefined) delete process.env.DATA_DIR
  else process.env.DATA_DIR = previousDataDir
  fs.rmSync(tempDataDir, { recursive: true, force: true })
})

const credentialsFile = () => path.join(tempDataDir, 'config', 'mcp-credentials.json')

beforeEach(async () => {
  fs.rmSync(path.join(tempDataDir, 'config', 'mcp-servers.json'), { force: true })
  fs.rmSync(credentialsFile(), { force: true })
  fake.reset()
  await manager.reload()
})

interface ApiBody {
  status: string
  loginId: string
  authUrl: string
  error?: string
  server: { oauth: { signedIn: boolean } }
  servers: ({ name: string; state: string } & Record<string, unknown>)[]
}

async function call(method: string, url: string, body?: unknown, options: { token?: string; origin?: string } = {}) {
  const res = await fetch(`${baseUrl}/api/mcp${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${options.token ?? adminToken}`,
      'Content-Type': 'application/json',
      ...(options.origin ? { Origin: options.origin } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, body: await res.json() as ApiBody }
}

async function waitForState(name: string, state: string) {
  for (let i = 0; i < 100; i++) {
    const { body } = await call('GET', '/servers')
    const entry = body.servers?.find(s => s.name === name)
    if (entry?.state === state) return entry
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`${name} never reached ${state}`)
}

async function addServer(extra: Record<string, unknown> = {}) {
  const created = await call('POST', '/servers', { name: 'remote', url: `${fake.base}/mcp`, ...extra })
  expect(created.status).toBe(201)
  return waitForState('remote', 'needs_sign_in')
}

/** Signs in through Axiom's callback route, as a browser on localhost would. */
async function signInViaCallback() {
  const started = await call('POST', '/servers/remote/oauth/start', {}, { origin: 'http://localhost:3000' })
  expect(started.status).toBe(200)
  const target = await fake.authorize(started.body.authUrl)
  const page = await fetch(`${baseUrl}${target.pathname}${target.search}`)
  expect(page.status).toBe(200)
  return started.body
}

describe('MCP OAuth sign-in for the instance', () => {
  it('shows "needs sign-in" and completes the sign-in when the service redirects back to Axiom', async () => {
    const entry = await addServer()
    expect(entry).toMatchObject({ state: 'needs_sign_in', oauth: { signedIn: false, clientId: null } })

    const started = await call('POST', '/servers/remote/oauth/start', {}, { origin: 'http://localhost:3000' })
    expect(started.body).toMatchObject({ status: 'pending', usesCallback: true })
    const authUrl = new URL(started.body.authUrl)
    expect(authUrl.origin + authUrl.pathname).toBe(`${fake.base}/authorize`)
    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/mcp/oauth/callback')
    expect(fake.registrations).toHaveLength(1)
    expect(fake.registrations[0]).toMatchObject({ client_name: 'Axiom' })

    expect((await call('GET', `/oauth/status/${started.body.loginId}`)).body).toEqual({ status: 'pending' })

    const target = await fake.authorize(started.body.authUrl)
    const page = await fetch(`${baseUrl}${target.pathname}${target.search}`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Signed in')

    const status = await call('GET', `/oauth/status/${started.body.loginId}`)
    expect(status.body.status).toBe('completed')
    const connected = await waitForState('remote', 'connected')
    expect(connected).toMatchObject({ toolCount: 1, oauth: { signedIn: true } })

    const listing = JSON.stringify((await call('GET', '/servers')).body)
    expect(listing).not.toMatch(/at-\d|rt-\d/)
    expect(fs.readFileSync(credentialsFile(), 'utf-8')).not.toMatch(/at-\d|rt-\d|access_token/)
  })

  it('uses an HTTPS origin as callback target', async () => {
    await addServer()
    const started = await call('POST', '/servers/remote/oauth/start', {}, { origin: 'https://axiom.example.com' })
    expect(new URL(started.body.authUrl).searchParams.get('redirect_uri')).toBe('https://axiom.example.com/api/mcp/oauth/callback')
  })

  it('completes with a pasted URL on plain HTTP and refuses a wrong state or path', async () => {
    await addServer()
    const started = await call('POST', '/servers/remote/oauth/start', {}, { origin: 'http://192.168.1.20:3000' })
    expect(started.body).toMatchObject({ status: 'pending', usesCallback: false })
    expect(new URL(started.body.authUrl).searchParams.get('redirect_uri')).toBe('http://127.0.0.1/callback')

    const redirected = await fake.authorize(started.body.authUrl)
    const wrongState = new URL(redirected)
    wrongState.searchParams.set('state', 'forged')
    const wrongPath = new URL(redirected)
    wrongPath.pathname = '/elsewhere'
    for (const url of [wrongState, wrongPath]) {
      const res = await call('POST', '/servers/remote/oauth/complete', { loginId: started.body.loginId, redirectUrl: url.href })
      expect(res.status).toBe(400)
    }
    const forgedCallback = await fetch(`${baseUrl}/api/mcp/oauth/callback?code=x&state=forged`)
    expect(forgedCallback.status).toBe(404)

    const done = await call('POST', '/servers/remote/oauth/complete', { loginId: started.body.loginId, redirectUrl: redirected.href })
    expect(done.status).toBe(200)
    await waitForState('remote', 'connected')
  })

  it('refreshes an expired access token once for concurrent calls and shows "needs sign-in" when rejected', async () => {
    await addServer()
    await signInViaCallback()
    const connection = await manager.connect('remote')

    fake.accessTokens.clear()
    const results = await Promise.all([connection.client.listTools(), connection.client.listTools(), connection.client.listTools()])
    expect(results.every(tools => tools.length === 1)).toBe(true)
    expect(fake.refreshCount).toBe(1)

    fake.accessTokens.clear()
    fake.refreshTokens.clear()
    await expect(connection.client.listTools()).rejects.toThrow()
    await manager.reconnect('remote')
    await waitForState('remote', 'needs_sign_in')
  })

  it('signs out: deletes the tokens and disconnects', async () => {
    await addServer()
    await signInViaCallback()
    await waitForState('remote', 'connected')

    const out = await call('DELETE', '/servers/remote/oauth')
    expect(out.status).toBe(200)
    expect(out.body.server.oauth.signedIn).toBe(false)
    expect(JSON.parse(fs.readFileSync(credentialsFile(), 'utf-8')).servers.remote).toBeUndefined()
    await waitForState('remote', 'needs_sign_in')
  })

  it('never sends stored tokens to a changed URL and drops them when the URL is saved', async () => {
    await addServer()
    await signInViaCallback()
    await waitForState('remote', 'connected')
    const movedUrl = `${fake.base}/mcp?moved=1`

    const tested = await call('POST', '/servers/test', { name: 'remote', url: movedUrl, previousName: 'remote', credentials: {} })
    expect(tested.body).toMatchObject({ ok: false, error: 'needs sign-in' })
    expect((await call('GET', '/servers')).body.servers.find(s => s.name === 'remote')).toMatchObject({ state: 'connected', oauth: { signedIn: true } })

    const updated = await call('PUT', '/servers/remote', { name: 'remote', url: movedUrl })
    expect(updated.body.server.oauth.signedIn).toBe(false)
    expect(JSON.parse(fs.readFileSync(credentialsFile(), 'utf-8')).servers.remote).toBeUndefined()
    await waitForState('remote', 'needs_sign_in')
  })

  it('completes a sign-in to a URL without a path', async () => {
    expect((await call('POST', '/servers', { name: 'remote', url: fake.base })).status).toBe(201)
    const started = await signInViaCallback()
    const status = await call('GET', `/oauth/status/${started.loginId}`)
    expect(status.body).toMatchObject({ status: 'completed', server: { oauth: { signedIn: true } } })
  })

  it('drops the tokens when an import replaces the server with another URL', async () => {
    await addServer()
    await signInViaCallback()
    await waitForState('remote', 'connected')
    const snippet = JSON.stringify({ mcpServers: { remote: { url: `${fake.base}/mcp?moved=1` } } })
    const imported = await call('POST', '/servers/import', { snippet, replace: ['remote'] })
    expect(imported.status).toBe(200)
    expect(JSON.parse(fs.readFileSync(credentialsFile(), 'utf-8')).servers.remote).toBeUndefined()
    await waitForState('remote', 'needs_sign_in')
  })

  it('expires a pending sign-in when its status is polled', async () => {
    await addServer()
    const started = await call('POST', '/servers/remote/oauth/start', {}, { origin: 'http://localhost:3000' })
    expect((await call('GET', `/oauth/status/${started.body.loginId}`)).body).toMatchObject({ status: 'pending' })
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000)
    try {
      expect((await call('GET', `/oauth/status/${started.body.loginId}`)).status).toBe(404)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('uses a pre-registered client instead of dynamic registration', async () => {
    const entry = await addServer({ oauth: { clientId: 'pre-1', clientSecret: 'client-secret-1', scope: 'read write' } })
    expect(entry.oauth).toEqual({ signedIn: false, clientId: 'pre-1', scope: 'read write', hasClientSecret: true })
    expect(JSON.stringify(entry)).not.toContain('client-secret-1')
    expect(fs.readFileSync(path.join(tempDataDir, 'config', 'mcp-servers.json'), 'utf-8')).not.toContain('client-secret-1')

    const started = await signInViaCallback()
    const authUrl = new URL(started.authUrl)
    expect(authUrl.searchParams.get('client_id')).toBe('pre-1')
    expect(authUrl.searchParams.get('scope')).toBe('read write')
    expect(fake.registrations).toHaveLength(0)
    const exchange = fake.tokenRequests.at(-1)!
    const basic = exchange.authorization ? Buffer.from(exchange.authorization.replace(/^Basic /, ''), 'base64').toString() : ''
    expect(basic.includes('client-secret-1') || exchange.params.get('client_secret') === 'client-secret-1').toBe(true)
    await waitForState('remote', 'connected')
  })

  it('refuses sign-in for non-admins and for servers with an Authorization header', async () => {
    await addServer()
    expect((await call('POST', '/servers/remote/oauth/start', {}, { token: userToken })).status).toBe(403)
    await call('POST', '/servers', { name: 'static', url: `${fake.base}/mcp`, headers: { Authorization: 'Bearer x' } })
    expect((await call('POST', '/servers/static/oauth/start', {}, { origin: 'http://localhost:3000' })).status).toBe(400)
  })
})

describe('MCP OAuth sign-in per user', () => {
  const userCredentialsFile = () => path.join(tempDataDir, 'users', 'user', 'mcp-credentials.json')

  beforeEach(() => {
    fs.rmSync(userCredentialsFile(), { force: true })
  })

  async function ownServer() {
    const { body } = await call('GET', '/me/servers', undefined, { token: userToken })
    return body.servers.find(s => s.name === 'remote')!
  }

  async function waitForOwnState(state: string) {
    for (let i = 0; i < 100; i++) {
      const entry = await ownServer()
      if (entry.state === state) return entry
      await new Promise(r => setTimeout(r, 20))
    }
    throw new Error(`remote never reached ${state} for the user`)
  }

  async function addPerUserServer() {
    expect((await call('POST', '/servers', { name: 'remote', url: `${fake.base}/mcp`, credentialMode: 'per_user' })).status).toBe(201)
  }

  async function ownSignIn() {
    const started = await call('POST', '/me/servers/remote/oauth/start', {}, { token: userToken, origin: 'http://localhost:3000' })
    expect(started.body).toMatchObject({ status: 'pending', usesCallback: true })
    const target = await fake.authorize(started.body.authUrl)
    expect((await fetch(`${baseUrl}${target.pathname}${target.search}`)).status).toBe(200)
    const status = await call('GET', `/me/oauth/status/${started.body.loginId}`, undefined, { token: userToken })
    expect(status.body).toMatchObject({ status: 'completed', server: { credentialSource: 'own', oauth: { signedIn: true } } })
    return started.body
  }

  it('shared: refuses a personal sign-in', async () => {
    await addServer()
    expect((await ownServer()).oauth).toBeNull()
    const res = await call('POST', '/me/servers/remote/oauth/start', {}, { token: userToken, origin: 'http://localhost:3000' })
    expect(res.status).toBe(403)
  })

  it('per_user: needs an own sign-in, ignores the instance sign-in and uses the own connection', async () => {
    await addPerUserServer()
    await signInViaCallback()
    expect((await call('GET', '/servers')).body.servers.find(s => s.name === 'remote')).toMatchObject({ oauth: { signedIn: true } })

    expect(await ownServer()).toMatchObject({ state: 'needs_sign_in', credentialSource: 'none', oauth: { signedIn: false } })
    await expect(manager.connect('remote', '2')).rejects.toThrow()

    await ownSignIn()
    expect(fs.readFileSync(userCredentialsFile(), 'utf-8')).not.toMatch(/at-\d|access_token/)
    const connection = await manager.connect('remote', '2')
    expect(connection.owner).toBe('2')
    expect(await waitForOwnState('connected')).toMatchObject({ credentialSource: 'own', toolCount: 1 })
    expect((await call('GET', '/servers')).body.servers.find(s => s.name === 'remote')).toMatchObject({ ownCredentialCount: 1 })

    const out = await call('DELETE', '/me/servers/remote/oauth', undefined, { token: userToken })
    expect(out.status).toBe(200)
    expect(out.body.server).toMatchObject({ state: 'needs_sign_in', credentialSource: 'none', oauth: { signedIn: false } })
    expect((await call('GET', '/servers')).body.servers.find(s => s.name === 'remote')).toMatchObject({ oauth: { signedIn: true } })
  })

  it('per_user_or_shared: uses the instance sign-in until the user signs in', async () => {
    await addServer({ credentialMode: 'per_user_or_shared' })
    await signInViaCallback()
    await waitForState('remote', 'connected')

    expect(await ownServer()).toMatchObject({ credentialSource: 'shared', oauth: { signedIn: false } })
    expect((await manager.connect('remote', '2')).owner).toBe('global')

    const started = await call('POST', '/me/servers/remote/oauth/start', {}, { token: userToken, origin: 'http://192.168.1.20:3000' })
    expect(started.body).toMatchObject({ status: 'pending', usesCallback: false })
    expect(await ownServer()).toMatchObject({ credentialSource: 'shared' })
    const redirected = await fake.authorize(started.body.authUrl)
    expect((await call('POST', '/me/servers/remote/oauth/complete', { loginId: started.body.loginId, redirectUrl: redirected.href })).status).toBe(404)
    const done = await call('POST', '/me/servers/remote/oauth/complete', { loginId: started.body.loginId, redirectUrl: redirected.href }, { token: userToken })
    expect(done.status).toBe(200)
    expect(done.body.server).toMatchObject({ credentialSource: 'own', oauth: { signedIn: true } })
    expect((await manager.connect('remote', '2')).owner).toBe('2')

    await call('DELETE', '/me/servers/remote/oauth', undefined, { token: userToken })
    expect(await ownServer()).toMatchObject({ credentialSource: 'shared', oauth: { signedIn: false } })
    expect((await manager.connect('remote', '2')).owner).toBe('global')
  })

  it('keeps another user out of a pending sign-in and removes the tokens with the server', async () => {
    await addPerUserServer()
    const started = await call('POST', '/me/servers/remote/oauth/start', {}, { token: userToken, origin: 'http://localhost:3000' })
    expect((await call('GET', `/oauth/status/${started.body.loginId}`)).status).toBe(404)
    await ownSignIn()
    expect(JSON.parse(fs.readFileSync(userCredentialsFile(), 'utf-8')).servers.remote).toBeDefined()
    expect((await call('DELETE', '/servers/remote')).status).toBe(200)
    expect(JSON.parse(fs.readFileSync(userCredentialsFile(), 'utf-8')).servers.remote).toBeUndefined()
  })
})
