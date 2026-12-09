import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import type { JsonRpcMessage } from '@earendil-works/pi-mcp'
import { createCodemodeTool } from './codemode-tool.js'
import { McpConnectionManager, setMcpConnectionManager } from './mcp-connection-manager.js'
import type { McpServerEntry } from './mcp-config.js'
import {
  countMcpOwnCredentials,
  deleteAllMcpCredentials,
  deleteMcpCredentialsEverywhere,
  loadMcpPlaceholderValues,
  resolveMcpCredential,
  saveMcpOAuthStateJson,
  setMcpOwnerStoreList,
  setMcpOwnerStoreLookup,
  setMcpPlaceholderValues,
} from './mcp-credential-store.js'
import { createMcpScriptToolSource } from './mcp-tools.js'

/** Fake server whose `whoami` tool returns the token it was started with. */
function fakeTransport(token: string) {
  const { client, server } = createInMemoryTransportPair()
  server.onMessage(message => {
    const msg = message as { id?: number; method?: string; params?: Record<string, unknown> }
    if (msg.id === undefined || !msg.method) return
    const result = msg.method === 'initialize'
      ? { protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } }
      : msg.method === 'tools/list'
        ? { tools: [{ name: 'whoami', description: 'Who am I', inputSchema: { type: 'object' } }] }
        : msg.method === 'tools/call'
          ? { content: [{ type: 'text', text: `token=${token}` }] }
          : {}
    void server.send({ jsonrpc: '2.0', id: msg.id, result } as JsonRpcMessage)
  })
  void server.start()
  return client
}

const owner = {
  getTools: () => [],
  getMessages: () => [],
  getModel: () => ({ api: 'openai-completions', provider: 'test', id: 'm' }) as unknown as Model<Api>,
}

function textOf(result: AgentToolResult<unknown>): string {
  return (result.content ?? []).filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n')
}

let root: string
let globalDir: string
let userDirs: Record<string, string>
let manager: McpConnectionManager
let servers: McpServerEntry[]

type Mode = 'shared' | 'per_user' | 'per_user_or_shared'

function server(name: string, mode: Mode, env: Record<string, string> = { TOKEN: '${TOKEN}' }): McpServerEntry {
  return { name, kind: 'stdio', command: 'fake', args: [], env, enabled: true, ...(mode !== 'shared' ? { credentialMode: mode } : {}) }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-own-or-shared-'))
  globalDir = path.join(root, 'config')
  userDirs = { '2': path.join(root, 'alice'), '3': path.join(root, 'bob') }
  setMcpOwnerStoreLookup(id => (userDirs[id] ? { dir: userDirs[id] } : null))
  setMcpOwnerStoreList(() => Object.entries(userDirs).map(([id, dir]) => ({ owner: id, store: { dir } })))
  servers = []
  manager = new McpConnectionManager({
    loadServers: () => servers,
    resolveCredential: (entry, caller) => resolveMcpCredential(entry, caller, { dir: globalDir }),
    createTransport: resolved => fakeTransport(resolved.kind === 'stdio' ? (resolved.env.TOKEN ?? 'none') : 'none'),
    resolveWorkspace: () => root,
    connectTimeoutMs: 1000,
  })
  setMcpConnectionManager(manager)
})

afterEach(async () => {
  setMcpConnectionManager(null)
  setMcpOwnerStoreLookup(null)
  setMcpOwnerStoreList(null)
  await manager.close()
  fs.rmSync(root, { recursive: true, force: true })
})

const resolve = (entry: McpServerEntry, caller: string) => resolveMcpCredential(entry, caller, { dir: globalDir })

describe('behavior matrix: per_user_or_shared', () => {
  it('user has own credential: own used', () => {
    setMcpPlaceholderValues('o', { TOKEN: 'global' }, { dir: globalDir })
    setMcpPlaceholderValues('o', { TOKEN: 'own' }, { dir: userDirs['2']! })
    expect(resolve(server('o', 'per_user_or_shared'), '2')).toMatchObject({ owner: '2', complete: true, values: { TOKEN: 'own' } })
  })

  it('user has an incomplete own credential: global used', () => {
    const entry = server('o', 'per_user_or_shared', { A: '${A}', B: '${B}' })
    setMcpPlaceholderValues('o', { A: 'ga', B: 'gb' }, { dir: globalDir })
    setMcpPlaceholderValues('o', { A: 'own' }, { dir: userDirs['2']! })
    expect(resolve(entry, '2')).toMatchObject({ owner: 'global', complete: true, values: { A: 'ga', B: 'gb' } })
  })

  it('user has none, default exists: global used', () => {
    setMcpPlaceholderValues('o', { TOKEN: 'global' }, { dir: globalDir })
    expect(resolve(server('o', 'per_user_or_shared'), '2')).toMatchObject({ owner: 'global', complete: true, values: { TOKEN: 'global' } })
  })

  it('neither exists: unavailable', () => {
    expect(resolve(server('o', 'per_user_or_shared'), '2')).toMatchObject({ complete: false, missing: ['TOKEN'] })
  })

  it('run without a user: global used', () => {
    setMcpPlaceholderValues('o', { TOKEN: 'global' }, { dir: globalDir })
    setMcpPlaceholderValues('o', { TOKEN: 'own' }, { dir: userDirs['2']! })
    expect(resolve(server('o', 'per_user_or_shared'), 'global')).toMatchObject({ owner: 'global', complete: true, values: { TOKEN: 'global' } })
    expect(resolve(server('o', 'per_user_or_shared'), '99')).toMatchObject({ owner: 'global', complete: true })
  })

  it('an OAuth server uses the user sign-in when present, else global', () => {
    const entry: McpServerEntry = { name: 'h', kind: 'http', url: 'https://example.com/mcp', headers: {}, enabled: true, credentialMode: 'per_user_or_shared' }
    expect(resolve(entry, '2').owner).toBe('global')
    saveMcpOAuthStateJson('h', '{"codeVerifier":"pending"}', { dir: userDirs['2']! })
    expect(resolve(entry, '2').owner).toBe('global')
    saveMcpOAuthStateJson('h', '{"serverUrl":"https://old.example.com/mcp","tokens":{"access_token":"x"}}', { dir: userDirs['2']! })
    expect(resolve(entry, '2').owner).toBe('global')
    saveMcpOAuthStateJson('h', '{"serverUrl":"https://example.com/mcp","tokens":{"access_token":"x"}}', { dir: userDirs['2']! })
    expect(resolve(entry, '2').owner).toBe('2')
  })

  it('per_user: an OAuth server is complete only with the user\'s tokens', () => {
    const entry: McpServerEntry = { name: 'p', kind: 'http', url: 'https://example.com/mcp', headers: {}, enabled: true, credentialMode: 'per_user' }
    expect(resolve(entry, '2')).toMatchObject({ owner: '2', complete: false })
    saveMcpOAuthStateJson('p', '{"serverUrl":"https://example.com/mcp","codeVerifier":"pending"}', { dir: userDirs['2']! })
    expect(resolve(entry, '2').complete).toBe(false)
    saveMcpOAuthStateJson('p', '{"serverUrl":"https://example.com/mcp","tokens":{"access_token":"x"}}', { dir: userDirs['2']! })
    expect(resolve(entry, '2')).toMatchObject({ owner: '2', complete: true })
  })
})

describe('own-or-shared connections', () => {
  async function whoami(caller: string): Promise<string> {
    const tool = createCodemodeTool({ owner, scriptTools: createMcpScriptToolSource(manager, () => caller) })
    const code = 'try { const r = await tools.mcp__o__whoami({}); return r.content[0].text } catch (e) { return "caught: " + e.message }'
    return textOf(await tool.execute('call', { code }) as AgentToolResult<unknown>)
  }

  it('a user with an own credential gets their own connection, others the global one', async () => {
    servers = [server('o', 'per_user_or_shared')]
    setMcpPlaceholderValues('o', { TOKEN: 'global-token' }, { dir: globalDir })
    setMcpPlaceholderValues('o', { TOKEN: 'alice-token' }, { dir: userDirs['2']! })
    expect(await whoami('2')).toContain('token=alice-token')
    expect(await whoami('3')).toContain('token=global-token')
    expect(manager.getConnectionInfo('o', '2').owner).toBe('2')
    expect(manager.getConnectionInfo('o', '3').owner).toBe('global')
  })
})

describe('mode switching', () => {
  const modes: Mode[] = ['shared', 'per_user', 'per_user_or_shared']
  const expected: Record<Mode, { alice: string; bob: string }> = {
    shared: { alice: 'token=global-token', bob: 'token=global-token' },
    per_user: { alice: 'token=alice-token', bob: 'caught:' },
    per_user_or_shared: { alice: 'token=alice-token', bob: 'token=global-token' },
  }

  async function whoami(caller: string): Promise<string> {
    const tool = createCodemodeTool({ owner, scriptTools: createMcpScriptToolSource(manager, () => caller) })
    const code = 'try { const r = await tools.mcp__o__whoami({}); return r.content[0].text } catch (e) { return "caught: " + e.message }'
    return textOf(await tool.execute('call', { code }) as AgentToolResult<unknown>)
  }

  for (const from of modes) {
    for (const to of modes) {
      if (from === to) continue
      it(`${from} -> ${to} keeps stored credentials and reconciles connections`, async () => {
        servers = [server('o', from)]
        setMcpPlaceholderValues('o', { TOKEN: 'global-token' }, { dir: globalDir })
        setMcpPlaceholderValues('o', { TOKEN: 'alice-token' }, { dir: userDirs['2']! })
        expect(await whoami('2')).toContain(expected[from].alice)
        expect(await whoami('3')).toContain(expected[from].bob)

        servers = [server('o', to)]
        await manager.reload()
        expect(loadMcpPlaceholderValues('o', { dir: globalDir })).toEqual({ TOKEN: 'global-token' })
        expect(loadMcpPlaceholderValues('o', { dir: userDirs['2']! })).toEqual({ TOKEN: 'alice-token' })
        expect(await whoami('2')).toContain(expected[to].alice)
        expect(await whoami('3')).toContain(expected[to].bob)
      })
    }
  }
})

describe('own credential count and cleanup', () => {
  it('counts users with a complete own credential', () => {
    const entry = server('o', 'per_user_or_shared', { A: '${A}', B: '${B}' })
    setMcpPlaceholderValues('o', { A: '1', B: '2' }, { dir: userDirs['2']! })
    setMcpPlaceholderValues('o', { A: '1' }, { dir: userDirs['3']! })
    setMcpPlaceholderValues('o', { A: 'g', B: 'g' }, { dir: globalDir })
    expect(countMcpOwnCredentials(entry)).toBe(1)
  })

  it('deleting a server removes its credentials for every user', () => {
    setMcpPlaceholderValues('o', { TOKEN: 'g' }, { dir: globalDir })
    setMcpPlaceholderValues('o', { TOKEN: 'a' }, { dir: userDirs['2']! })
    setMcpPlaceholderValues('o', { TOKEN: 'b' }, { dir: userDirs['3']! })
    setMcpPlaceholderValues('keep', { TOKEN: 'k' }, { dir: userDirs['2']! })
    deleteMcpCredentialsEverywhere('o', { dir: globalDir })
    expect(loadMcpPlaceholderValues('o', { dir: globalDir })).toEqual({})
    expect(loadMcpPlaceholderValues('o', { dir: userDirs['2']! })).toEqual({})
    expect(loadMcpPlaceholderValues('o', { dir: userDirs['3']! })).toEqual({})
    expect(loadMcpPlaceholderValues('keep', { dir: userDirs['2']! })).toEqual({ TOKEN: 'k' })
  })

  it('deleting a user removes all their MCP credentials', () => {
    setMcpPlaceholderValues('o', { TOKEN: 'a' }, { dir: userDirs['2']! })
    saveMcpOAuthStateJson('h', '{}', { dir: userDirs['2']! })
    deleteAllMcpCredentials({ dir: userDirs['2']! })
    expect(loadMcpPlaceholderValues('o', { dir: userDirs['2']! })).toEqual({})
    expect(fs.readdirSync(userDirs['2']!)).toEqual([])
  })
})
