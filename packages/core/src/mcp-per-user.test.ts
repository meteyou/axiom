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
import { parseMcpServers, saveMcpServer } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import { resolveMcpCredential, setMcpOwnerStoreLookup, setMcpPlaceholderValues } from './mcp-credential-store.js'
import { createMcpScriptToolSource } from './mcp-tools.js'
import { listMcpServersForPrompt } from './mcp-prompt-section.js'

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

function server(name: string, mode: 'shared' | 'per_user', env: Record<string, string> = { TOKEN: '${TOKEN}' }): McpServerEntry {
  return { name, kind: 'stdio', command: 'fake', args: [], env, enabled: true, ...(mode === 'per_user' ? { credentialMode: mode } : {}) }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-per-user-'))
  globalDir = path.join(root, 'config')
  userDirs = { '2': path.join(root, 'alice'), '3': path.join(root, 'bob') }
  setMcpOwnerStoreLookup(id => (userDirs[id] ? { dir: userDirs[id] } : null))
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
  await manager.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('credential mode config', () => {
  it('reads and writes the credential mode, defaulting to shared', () => {
    const entries = parseMcpServers({ mcpServers: { a: { command: 'x' }, b: { command: 'x', credentialMode: 'per_user' }, c: { command: 'x', credentialMode: 'bogus' } } }, { warn: () => {} })
    expect(entries.map(e => [e.name, e.credentialMode])).toEqual([['a', undefined], ['b', 'per_user']])
    const saved = saveMcpServer('d', { command: 'x', args: [], env: {}, enabled: true, credentialMode: 'per_user' }, { configDir: root })
    expect(saved.credentialMode).toBe('per_user')
    const kept = saveMcpServer('d', { command: 'y', args: [], env: {}, enabled: true }, { configDir: root, previousName: 'd' })
    expect(kept.credentialMode).toBe('per_user')
    const shared = saveMcpServer('d', { command: 'y', args: [], env: {}, enabled: true, credentialMode: 'shared' }, { configDir: root, previousName: 'd' })
    expect(shared.credentialMode).toBeUndefined()
  })
})

describe('behavior matrix: shared and per_user', () => {
  it('user has own credential: shared uses global, per_user uses own', () => {
    setMcpPlaceholderValues('s', { TOKEN: 'global' }, { dir: globalDir })
    setMcpPlaceholderValues('s', { TOKEN: 'own' }, { dir: userDirs['2']! })
    setMcpPlaceholderValues('p', { TOKEN: 'global' }, { dir: globalDir })
    setMcpPlaceholderValues('p', { TOKEN: 'own' }, { dir: userDirs['2']! })
    expect(resolveMcpCredential(server('s', 'shared'), '2', { dir: globalDir })).toMatchObject({ owner: 'global', complete: true, values: { TOKEN: 'global' } })
    expect(resolveMcpCredential(server('p', 'per_user'), '2', { dir: globalDir })).toMatchObject({ owner: '2', complete: true, values: { TOKEN: 'own' } })
  })

  it('user has none, default exists: shared uses global, per_user is unavailable', () => {
    setMcpPlaceholderValues('s', { TOKEN: 'global' }, { dir: globalDir })
    setMcpPlaceholderValues('p', { TOKEN: 'global' }, { dir: globalDir })
    expect(resolveMcpCredential(server('s', 'shared'), '2', { dir: globalDir })).toMatchObject({ owner: 'global', complete: true })
    expect(resolveMcpCredential(server('p', 'per_user'), '2', { dir: globalDir })).toMatchObject({ owner: '2', complete: false, missing: ['TOKEN'] })
  })

  it('neither exists: both unavailable', () => {
    expect(resolveMcpCredential(server('s', 'shared'), '2', { dir: globalDir }).complete).toBe(false)
    expect(resolveMcpCredential(server('p', 'per_user'), '2', { dir: globalDir }).complete).toBe(false)
  })

  it('run without a user: shared uses global, per_user is unavailable', () => {
    setMcpPlaceholderValues('s', { TOKEN: 'global' }, { dir: globalDir })
    setMcpPlaceholderValues('p', { TOKEN: 'global' }, { dir: globalDir })
    expect(resolveMcpCredential(server('s', 'shared'), 'global', { dir: globalDir })).toMatchObject({ owner: 'global', complete: true })
    expect(resolveMcpCredential(server('p', 'per_user'), 'global', { dir: globalDir }).complete).toBe(false)
    expect(resolveMcpCredential(server('p', 'per_user'), '99', { dir: globalDir }).complete).toBe(false)
  })

  it('a server without placeholders uses global whatever its mode', () => {
    expect(resolveMcpCredential(server('p', 'per_user', {}), '2', { dir: globalDir })).toMatchObject({ owner: 'global', complete: true })
    expect(resolveMcpCredential(server('p', 'per_user', {}), 'global', { dir: globalDir })).toMatchObject({ owner: 'global', complete: true })
  })
})

describe('per-user connections', () => {
  function codemode(caller: string) {
    return createCodemodeTool({ owner, scriptTools: createMcpScriptToolSource(manager, () => caller) })
  }

  async function run(caller: string, code: string): Promise<string> {
    return textOf(await codemode(caller).execute('call', { code }) as AgentToolResult<unknown>)
  }

  it('gives two users separate connections, each with their own credential', async () => {
    servers = [server('p', 'per_user')]
    setMcpPlaceholderValues('p', { TOKEN: 'alice-token' }, { dir: userDirs['2']! })
    setMcpPlaceholderValues('p', { TOKEN: 'bob-token' }, { dir: userDirs['3']! })
    expect(await run('2', 'const r = await tools.mcp__p__whoami({}); return r.content[0].text')).toContain('token=alice-token')
    expect(await run('3', 'const r = await tools.mcp__p__whoami({}); return r.content[0].text')).toContain('token=bob-token')
    expect(manager.getConnectionInfo('p', '2')).toMatchObject({ owner: '2', state: 'connected' })
    expect(manager.getConnectionInfo('p', '3')).toMatchObject({ owner: '3', state: 'connected' })
    expect(manager.getConnectionInfo('p', 'global').state).toBe('needs_credential')
  })

  it('hides a per_user server without credential from discovery and the prompt, and names the settings tab on a call', async () => {
    servers = [server('p', 'per_user'), server('open', 'per_user', {})]
    setMcpPlaceholderValues('p', { TOKEN: 'alice-token' }, { dir: userDirs['2']! })
    expect(listMcpServersForPrompt('2').map(s => s.name)).toEqual(['p', 'open'])
    expect(listMcpServersForPrompt('3').map(s => s.name)).toEqual(['open'])
    expect(listMcpServersForPrompt().map(s => s.name)).toEqual(['open'])

    const found = await run('3', 'return JSON.stringify((await searchTools("whoami")).map(t => t.name))')
    expect(found).toContain('mcp__open__whoami')
    expect(found).not.toContain('mcp__p__')

    const out = await run('3', 'try { await tools.mcp__p__whoami({}) } catch (e) { return "caught: " + e.message }')
    expect(out).toContain('caught: MCP server "p" is unavailable')
    expect(out).toContain('Settings → MCP')
  })

  it('uses a credential set mid-session in the next script', async () => {
    servers = [server('p', 'per_user')]
    const tool = codemode('2')
    const call = 'try { const r = await tools.mcp__p__whoami({}); return r.content[0].text } catch (e) { return "caught: " + e.message }'
    expect(textOf(await tool.execute('a', { code: call }) as AgentToolResult<unknown>)).toContain('caught:')
    setMcpPlaceholderValues('p', { TOKEN: 'first' }, { dir: userDirs['2']! })
    await manager.reload()
    expect(textOf(await tool.execute('b', { code: call }) as AgentToolResult<unknown>)).toContain('token=first')
    setMcpPlaceholderValues('p', { TOKEN: 'second' }, { dir: userDirs['2']! })
    await manager.reload()
    expect(textOf(await tool.execute('c', { code: call }) as AgentToolResult<unknown>)).toContain('token=second')
  })

  it('shared servers use one global connection for every user', async () => {
    servers = [server('s', 'shared')]
    setMcpPlaceholderValues('s', { TOKEN: 'global-token' }, { dir: globalDir })
    expect(await run('2', 'const r = await tools.mcp__s__whoami({}); return r.content[0].text')).toContain('token=global-token')
    expect(await run('3', 'const r = await tools.mcp__s__whoami({}); return r.content[0].text')).toContain('token=global-token')
    expect(manager.getConnectionInfo('s', '2').owner).toBe('global')
    expect(manager.getConnectionInfo('s', '3').owner).toBe('global')
  })
})

describe('idle connections', () => {
  it('closes a per-user connection after the idle period and reconnects on the next call; global stays open', async () => {
    const opened: string[] = []
    const closed: string[] = []
    const idle = new McpConnectionManager({
      loadServers: () => [server('p', 'per_user'), server('s', 'shared')],
      resolveCredential: (entry, caller) => resolveMcpCredential(entry, caller, { dir: globalDir }),
      createTransport: (resolved, connOwner) => {
        const transport = fakeTransport(resolved.kind === 'stdio' ? (resolved.env.TOKEN ?? 'none') : 'none')
        const label = `${resolved.name}:${connOwner}`
        opened.push(label)
        const close = transport.close.bind(transport)
        transport.close = async () => { closed.push(label); await close() }
        return transport
      },
      resolveWorkspace: () => root,
      connectTimeoutMs: 1000,
      idleTimeoutMs: 500,
    })
    setMcpPlaceholderValues('p', { TOKEN: 'alice-token' }, { dir: userDirs['2']! })
    setMcpPlaceholderValues('s', { TOKEN: 'global-token' }, { dir: globalDir })
    try {
      const tool = createCodemodeTool({ owner, scriptTools: createMcpScriptToolSource(idle, () => '2') })
      const code = 'const a = await tools.mcp__p__whoami({}); const b = await tools.mcp__s__whoami({}); return a.content[0].text + b.content[0].text'
      expect(textOf(await tool.execute('a', { code }) as AgentToolResult<unknown>)).toContain('token=alice-token')
      expect(idle.getConnectionInfo('p', '2').state).toBe('connected')
      await new Promise(resolve => setTimeout(resolve, 1000))
      expect([...new Set(closed)]).toEqual(['p:2'])
      expect(idle.getConnectionInfo('p', '2').state).toBe('disconnected')
      expect(idle.getConnectionInfo('s', '2').state).toBe('connected')
      expect(textOf(await tool.execute('b', { code }) as AgentToolResult<unknown>)).toContain('token=alice-token')
      expect(opened.filter(label => label === 'p:2')).toHaveLength(2)
      expect(opened.filter(label => label === 's:global')).toHaveLength(1)
    } finally {
      await idle.close()
    }
  })
})
