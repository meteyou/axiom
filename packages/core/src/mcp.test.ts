import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import type { InMemoryTransport } from '@earendil-works/pi-mcp/testing'
import type { JsonRpcMessage } from '@earendil-works/pi-mcp'
import { Type } from 'typebox'
import { buildCodemodeDescription, createCodemodeTool, createNestedCallLogObserver } from './codemode-tool.js'
import { McpConnectionManager } from './mcp-connection-manager.js'
import { applyMcpPlaceholders, deleteMcpServer, isMcpToolHidden, loadMcpServers, mcpServerPlaceholders, parseMcpServers, saveMcpServer, setMcpServerEnabled } from './mcp-config.js'
import {
  deleteMcpCredentials,
  getMcpPlaceholderStatus,
  loadMcpPlaceholderValues,
  resolveMcpCredential,
  setMcpPlaceholderValues,
} from './mcp-credential-store.js'
import type { McpServerEntry, McpStdioServerEntry } from './mcp-config.js'
import { createMcpScriptToolSource } from './mcp-tools.js'
import { initDatabase } from './database.js'

interface FakeTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  call: (args: Record<string, unknown>) => FakeResult | Promise<FakeResult>
}

type FakeResult = { content: { type: 'text'; text: string }[]; isError?: boolean; structuredContent?: unknown }

/** A minimal MCP server on the server end of an in-memory transport pair. */
class FakeServer {
  connections = 0
  transports: InMemoryTransport[] = []
  constructor(public tools: FakeTool[], public instructions?: string) {}

  connect(): InMemoryTransport {
    const { client, server } = createInMemoryTransportPair()
    this.connections++
    this.transports.push(server)
    server.onMessage(message => void this.handle(server, message))
    void server.start()
    return client
  }

  async notifyToolsChanged(): Promise<void> {
    for (const transport of this.transports) {
      await transport.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' } as JsonRpcMessage).catch(() => {})
    }
  }

  async drop(): Promise<void> {
    for (const transport of this.transports.splice(0)) await transport.close()
  }

  private async handle(transport: InMemoryTransport, message: JsonRpcMessage): Promise<void> {
    const msg = message as { id?: number | string; method?: string; params?: Record<string, unknown> }
    if (msg.id === undefined || !msg.method) return
    let result: unknown
    if (msg.method === 'initialize') {
      result = {
        protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'fake', version: '1.0.0' },
        ...(this.instructions ? { instructions: this.instructions } : {}),
      }
    } else if (msg.method === 'tools/list') {
      result = {
        tools: this.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        })),
      }
    } else if (msg.method === 'tools/call') {
      const tool = this.tools.find(t => t.name === msg.params?.name)
      result = tool
        ? await tool.call((msg.params?.arguments ?? {}) as Record<string, unknown>)
        : { content: [{ type: 'text', text: 'unknown tool' }], isError: true }
    } else if (msg.method === 'ping') {
      result = {}
    } else {
      await transport.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not found' } } as JsonRpcMessage)
      return
    }
    await transport.send({ jsonrpc: '2.0', id: msg.id, result } as JsonRpcMessage)
  }
}

function stdio(name: string, extra: Partial<McpStdioServerEntry> = {}): McpServerEntry {
  return { name, kind: 'stdio', command: 'fake', args: [], env: {}, enabled: true, ...extra }
}

function makeOwner(tools: AgentTool[]) {
  return {
    getTools: () => tools,
    getMessages: () => [],
    getModel: () => ({ api: 'openai-completions', provider: 'test', id: 'm' }) as unknown as Model<Api>,
  }
}

function textOf(result: AgentToolResult<unknown>): string {
  return (result.content ?? []).filter(b => b.type === 'text').map(b => (b as { text: string }).text).join('\n')
}

const echo: FakeTool = {
  name: 'echo',
  description: 'Echo a message back',
  inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'text to echo' } }, required: ['message'] },
  call: args => ({ content: [{ type: 'text', text: `echo: ${String(args.message)}` }] }),
}

describe('MCP config store', () => {
  it('reads stdio entries and skips invalid, unsupported and clashing ones', () => {
    const warn = vi.fn()
    const entries = parseMcpServers({
      mcpServers: {
        files: { command: 'npx', args: ['-y', 'x'], env: { A: '1' }, cwd: 'sub', timeout: 5 },
        off: { command: 'x', enabled: false },
        'bad name!': { command: 'x' },
        remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' } },
        legacy: { type: 'sse', url: 'https://example.com/sse' },
        broken: { args: [] },
        'my-srv': { command: 'a' },
        my_srv: { command: 'b' },
      },
    }, { warn })
    expect(entries.map(e => e.name)).toEqual(['files', 'off', 'remote', 'my-srv'])
    expect(entries[2]).toMatchObject({ kind: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${T}' } })
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/legacy SSE transport is not supported; use the streamable HTTP URL/))
    expect(entries[0]).toMatchObject({ command: 'npx', args: ['-y', 'x'], env: { A: '1' }, cwd: 'sub', timeoutMs: 5000, enabled: true })
    expect(entries[1]!.enabled).toBe(false)
    expect(warn).toHaveBeenCalledTimes(4)
  })

  it('returns no servers without a file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-'))
    expect(loadMcpServers({ configDir: dir })).toEqual([])
    fs.writeFileSync(path.join(dir, 'mcp-servers.json'), JSON.stringify({ mcpServers: { a: { command: 'x' } } }))
    expect(loadMcpServers({ configDir: dir }).map(e => e.name)).toEqual(['a'])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('writes one server and keeps other entries and unknown fields', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-'))
    const file = path.join(dir, 'mcp-servers.json')
    fs.writeFileSync(file, JSON.stringify({ custom: 1, mcpServers: { a: { command: 'x', note: 'keep' }, b: { command: 'y', extra: true } } }))
    const input = { command: 'z', args: ['--v'], env: { K: 'v' }, enabled: true }
    saveMcpServer('a-2', input, { previousName: 'a', configDir: dir })
    setMcpServerEnabled('b', false, { configDir: dir })
    let raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
    expect(raw.custom).toBe(1)
    expect(raw.mcpServers).toEqual({ 'a-2': { command: 'z', note: 'keep', args: ['--v'], env: { K: 'v' }, enabled: true }, b: { command: 'y', extra: true, enabled: false } })
    expect(() => saveMcpServer('a_2', input, { configDir: dir })).toThrow(/only in "-" and "_"/)
    expect(() => saveMcpServer('bad name', input, { configDir: dir })).toThrow(/invalid server name/)
    deleteMcpServer('a-2', { configDir: dir })
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
    expect(Object.keys(raw.mcpServers)).toEqual(['b'])
    expect(() => deleteMcpServer('a2', { configDir: dir })).toThrow(/not found/)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('MCP in codemode', () => {
  let workspace: string
  let previousWorkspace: string | undefined
  let fakes: Record<string, FakeServer>
  let manager: McpConnectionManager
  let servers: McpServerEntry[]
  let failing: Set<string>

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-'))
    previousWorkspace = process.env.WORKSPACE_DIR
    process.env.WORKSPACE_DIR = workspace
    fakes = {
      github: new FakeServer([
        echo,
        {
          name: 'create_issue',
          description: 'Create a GitHub issue',
          inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
          call: args => ({ content: [{ type: 'text', text: `created ${String(args.title)}` }], structuredContent: { number: 7 } }),
        },
        { name: 'boom', description: 'Always fails', call: () => ({ content: [{ type: 'text', text: 'rate limited' }], isError: true }) },
        { name: 'big', description: 'Large output', call: () => ({ content: [{ type: 'text', text: 'x'.repeat(100_000) }] }) },
      ], 'GitHub server instructions'),
      'my-notes': new FakeServer([{ name: 'list_notes', description: 'List notes', call: () => ({ content: [{ type: 'text', text: 'n1' }] }) }]),
    }
    failing = new Set()
    servers = [stdio('github', { description: 'GitHub issues' }), stdio('my-notes'), stdio('off', { enabled: false })]
    manager = new McpConnectionManager({
      loadServers: () => servers,
      connectTimeoutMs: 500,
      createTransport: server => {
        if (failing.has(server.name)) {
          const { client } = createInMemoryTransportPair()
          client.start = async () => { throw new Error('spawn fake ENOENT') }
          return client
        }
        return fakes[server.name]!.connect()
      },
    })
  })

  afterEach(async () => {
    await manager.close()
    if (previousWorkspace === undefined) delete process.env.WORKSPACE_DIR
    else process.env.WORKSPACE_DIR = previousWorkspace
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  const declared = [{
    name: 'file_read', label: 'r', description: 'Read a file', parameters: Type.Object({ path: Type.String() }),
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }], details: {} }),
  }] as AgentTool[]

  function codemode(observer?: Parameters<typeof createCodemodeTool>[0]['observer']): AgentTool {
    return createCodemodeTool({ owner: makeOwner(declared), observer, scriptTools: createMcpScriptToolSource(manager) })
  }

  async function run(tool: AgentTool, code: string): Promise<AgentToolResult<Record<string, unknown>>> {
    return tool.execute('parent-1', { code }) as Promise<AgentToolResult<Record<string, unknown>>>
  }

  it('searches, describes and calls MCP tools; call resolves to the full call result', async () => {
    const tool = codemode()
    const out = textOf(await run(tool, `
      const found = await searchTools("create issue")
      const ns = await describeNamespace("github")
      const r = await tools.mcp__github__create_issue({ title: "hi" })
      return JSON.stringify({ first: found[0].name, ns, r })`))
    const json = JSON.parse(out.slice(out.indexOf('{')))
    expect(json.first).toBe('mcp__github__create_issue')
    expect(json.ns).toMatchObject({ name: 'mcp__github', description: 'GitHub issues', instructions: 'GitHub server instructions' })
    expect(json.ns.tools).toContain('mcp__github__echo')
    expect(json.r).toEqual({ content: [{ type: 'text', text: 'created hi' }], structuredContent: { number: 7 } })
    expect(fakes['my-notes']!.connections).toBe(1)
  })

  it('never declares MCP tools and keeps the description byte-identical', async () => {
    const withServers = codemode()
    const without = createCodemodeTool({ owner: makeOwner(declared) })
    expect(withServers.description).toBe(without.description)
    expect(withServers.description).toBe(buildCodemodeDescription(declared))
    expect(withServers.description).not.toContain('mcp__')
  })

  it('rejects in the script when the server flags an error', async () => {
    const out = textOf(await run(codemode(), `
      try { await tools.mcp__github__boom({}) } catch (e) { return "caught: " + e.message }`))
    expect(out).toContain('caught: rate limited')
  })

  it('connects lazily, only to servers the script names', async () => {
    expect(fakes.github!.connections).toBe(0)
    await run(codemode(), 'return await tools.mcp__my_notes__list_notes({})')
    expect(fakes.github!.connections).toBe(0)
    expect(fakes['my-notes']!.connections).toBe(1)
    await run(codemode(), 'return await tools.mcp__my_notes__list_notes({})')
    expect(fakes['my-notes']!.connections).toBe(1)
  })

  it('warm-up connects enabled servers in the background without blocking', async () => {
    manager.warmUp()
    expect(manager.getConnectionInfo('github').state).toBe('connecting')
    await vi.waitFor(() => expect(manager.getConnectionInfo('github').state).toBe('connected'))
    expect(manager.getConnectionInfo('off').state).toBe('disconnected')
  })

  it('reports a failed server by name and keeps others working', async () => {
    failing.add('github')
    const out = textOf(await run(codemode(), `
      const names = (await searchTools("notes")).map(t => t.name)
      let err
      try { await tools.mcp__github__echo({ message: "x" }) } catch (e) { err = e.message }
      return JSON.stringify({ names, err, notes: await tools.mcp__my_notes__list_notes({}) })`))
    const json = JSON.parse(out.slice(out.indexOf('{')))
    expect(json.err).toContain('MCP server "github" is unavailable')
    expect(json.err).toContain('ENOENT')
    expect(json.names).toContain('mcp__my_notes__list_notes')
    expect(json.notes).toMatchObject({ content: [{ text: 'n1' }] })
    expect(manager.getConnectionInfo('github').state).toBe('failed')
  })

  it('waits for a server that is still connecting', async () => {
    manager.warmUp()
    const out = textOf(await run(codemode(), 'return (await tools.mcp__github__echo({ message: "hi" })).content[0].text'))
    expect(out).toContain('echo: hi')
  })

  it('reconnects on the next call after the server dropped', async () => {
    const tool = codemode()
    await run(tool, 'return await tools.mcp__github__echo({ message: "a" })')
    await fakes.github!.drop()
    await vi.waitFor(() => expect(manager.getConnectionInfo('github').state).toBe('disconnected'))
    const out = textOf(await run(tool, 'return (await tools.mcp__github__echo({ message: "b" })).content[0].text'))
    expect(out).toContain('echo: b')
    expect(fakes.github!.connections).toBe(2)
  })

  it('reflects an announced tool-list change in the next script', async () => {
    const tool = codemode()
    await run(tool, 'return await tools.mcp__my_notes__list_notes({})')
    fakes['my-notes']!.tools.push({ name: 'add_note', description: 'Add a note', call: () => ({ content: [{ type: 'text', text: 'added' }] }) })
    const changed = new Promise<void>(resolve => manager.onToolsChanged(resolve))
    await fakes['my-notes']!.notifyToolsChanged()
    await changed
    const out = textOf(await run(tool, 'return (await tools.mcp__my_notes__add_note({})).content[0].text'))
    expect(out).toContain('added')
  })

  it('does not connect disabled servers and closes everything on shutdown', async () => {
    await run(codemode(), 'return await searchTools("x")')
    expect(manager.getConnectionInfo('github').state).toBe('connected')
    expect(manager.getConnectionInfo('off').state).toBe('disconnected')
    await manager.close()
    expect(manager.getConnectionInfo('github').state).toBe('disconnected')
    await expect(manager.connect('github')).rejects.toThrow(/shutting down/)
  })

  it('reload closes removed, disabled and changed servers and keeps unchanged ones', async () => {
    await manager.connect('github')
    await manager.connect('my-notes')
    const listener = vi.fn()
    manager.onToolsChanged(listener)
    servers = [stdio('github', { description: 'GitHub issues' }), stdio('my-notes', { enabled: false })]
    await manager.reload()
    expect(listener).toHaveBeenCalled()
    expect(manager.getConnectionInfo('github').state).toBe('connected')
    expect(fakes.github!.connections).toBe(1)
    expect(manager.getConnectionInfo('my-notes').state).toBe('disconnected')
    await expect(manager.connect('my-notes')).rejects.toThrow(/disabled/)
    servers = [stdio('github', { args: ['--new'] })]
    await manager.reload()
    await manager.connect('github')
    expect(fakes.github!.connections).toBe(2)
  })

  it('logs nested MCP calls with the parent call and size-limited text output', async () => {
    const db = initDatabase(path.join(workspace, 'db.sqlite'))
    const tool = codemode(createNestedCallLogObserver(db, () => 's1'))
    await run(tool, 'await tools.mcp__github__big({}); return "done"')
    const row = db.prepare('SELECT tool_name, parent_tool_call_id, output FROM tool_calls').get() as { tool_name: string; parent_tool_call_id: string; output: string }
    expect(row.tool_name).toBe('mcp__github__big')
    expect(row.parent_tool_call_id).toBe('parent-1')
    expect(row.output.length).toBeLessThan(30_000)
    expect(row.output).not.toContain('structuredContent')
  })

  it('hides tools by exact name or pattern; an exact name wins over a pattern', async () => {
    expect(isMcpToolHidden(['create_*', '!create_issue'], 'create_issue')).toBe(false)
    expect(isMcpToolHidden(['create_*'], 'create_issue')).toBe(true)
    expect(isMcpToolHidden(['b*g'], 'big')).toBe(true)
    expect(isMcpToolHidden(['bo'], 'boom')).toBe(false)

    servers[0] = stdio('github', { hiddenTools: ['b*', 'echo'] })
    const out = textOf(await run(codemode(), `
      const names = ALL_TOOLS.map(t => t.name).filter(n => n.startsWith("mcp__github"))
      let error = ""
      try { await tools.mcp__github__echo({ message: "x" }) } catch (e) { error = e.message }
      return JSON.stringify({ names, error })`))
    const json = JSON.parse(out.slice(out.indexOf('{')))
    expect(json.names).toEqual(['mcp__github__create_issue'])
    expect(json.error).not.toBe('')
  })

  it('rejects a call that exceeds the server timeout', async () => {
    fakes.github!.tools.push({ name: 'slow', call: () => new Promise(() => {}) })
    servers[0] = stdio('github', { timeoutMs: 50 })
    const out = textOf(await run(codemode(), `
      try { await tools.mcp__github__slow({}) } catch (e) { return "caught: " + e.message }`))
    expect(out).toMatch(/caught: .*tim/i)
  })

  it('tests a server on a temporary connection without touching saved ones', async () => {
    const ok = await manager.test(stdio('github'), {})
    expect(ok).toMatchObject({ ok: true, instructions: 'GitHub server instructions' })
    expect(ok.ok && ok.tools.length).toBe(4)
    expect(manager.getConnectionInfo('github').state).toBe('disconnected')
    failing.add('github')
    expect(await manager.test(stdio('github'), {})).toMatchObject({ ok: false, error: expect.stringContaining('ENOENT') })
  })
})

describe('MCP credentials and HTTP servers', () => {
  let dir: string
  let httpServer: http.Server
  let url: string
  let failuresLeft = 0
  let failStatus = 503
  let requests = 0
  let seenAuth: string[] = []

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-mcp-cred-'))
    failuresLeft = 0
    failStatus = 503
    requests = 0
    seenAuth = []
    httpServer = http.createServer((req, res) => {
      requests++
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      seenAuth.push(String(req.headers.authorization))
      if (failuresLeft > 0) {
        failuresLeft--
        res.writeHead(failStatus).end('busy')
        return
      }
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method: string; params?: Record<string, unknown> }
        if (msg.id === undefined) {
          res.writeHead(202).end()
          return
        }
        const result = msg.method === 'initialize'
          ? { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'http-fake', version: '1' } }
          : msg.method === 'tools/list' ? { tools: [echo].map(t => ({ name: t.name, inputSchema: t.inputSchema })) } : {}
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      })
    })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}/mcp`
  })

  afterEach(async () => {
    httpServer.closeAllConnections()
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function remote(): McpServerEntry {
    return { name: 'remote', kind: 'http', url, headers: { Authorization: 'Bearer ${TOKEN}' }, enabled: true }
  }

  function managerFor(servers: McpServerEntry[]) {
    return new McpConnectionManager({
      loadServers: () => servers,
      resolveCredential: (server, caller) => resolveMcpCredential(server, caller, { dir }),
      resolveWorkspace: () => dir,
      connectRetryDelaysMs: [5, 5],
      connectTimeoutMs: 2000,
    })
  }

  it('finds placeholders in env and headers and fills them in', () => {
    const entry = stdio('s', { env: { A: '${X}-${Y}', B: 'plain', C: '${X}' } })
    expect(mcpServerPlaceholders(entry)).toEqual(['X', 'Y'])
    expect(applyMcpPlaceholders(entry, { X: '1' })).toMatchObject({ env: { A: '1-${Y}', B: 'plain', C: '1' } })
    expect(mcpServerPlaceholders(remote())).toEqual(['TOKEN'])
  })

  it('stores values encrypted, reports only masked previews and deletes them with the server', () => {
    setMcpPlaceholderValues('remote', { TOKEN: 'supersecret-token' }, { dir })
    const raw = fs.readFileSync(path.join(dir, 'mcp-credentials.json'), 'utf-8')
    expect(raw).not.toContain('supersecret-token')
    expect(loadMcpPlaceholderValues('remote', { dir })).toEqual({ TOKEN: 'supersecret-token' })
    const status = getMcpPlaceholderStatus(remote(), { dir })
    expect(status).toEqual([{ name: 'TOKEN', configured: true, maskedValue: expect.not.stringContaining('secret') }])
    expect(resolveMcpCredential(remote(), 'global', { dir })).toMatchObject({ owner: 'global', complete: true })
    setMcpPlaceholderValues('remote', { TOKEN: null }, { dir })
    expect(resolveMcpCredential(remote(), 'global', { dir })).toMatchObject({ complete: false, missing: ['TOKEN'] })
    setMcpPlaceholderValues('remote', { TOKEN: 'x' }, { dir })
    deleteMcpCredentials('remote', { dir })
    expect(loadMcpPlaceholderValues('remote', { dir })).toEqual({})
    expect(process.env.TOKEN).toBeUndefined()
  })

  it('does not connect without a credential and reconnects when it is set or cleared', async () => {
    const manager = managerFor([remote()])
    expect(manager.getConnectionInfo('remote').state).toBe('needs_credential')
    await expect(manager.connect('remote')).rejects.toThrow(/MCP server "remote" is unavailable: needs credential.*TOKEN/)
    expect(requests).toBe(0)

    setMcpPlaceholderValues('remote', { TOKEN: 'one' }, { dir })
    await manager.reload()
    const first = await manager.connect('remote')
    expect(first.tools.map(t => t.name)).toEqual(['echo'])
    expect(seenAuth).toContain('Bearer one')

    setMcpPlaceholderValues('remote', { TOKEN: 'two' }, { dir })
    await manager.reload()
    const second = await manager.connect('remote')
    expect(second).not.toBe(first)
    expect(seenAuth.at(-1)).toBe('Bearer two')

    setMcpPlaceholderValues('remote', { TOKEN: null }, { dir })
    await manager.reload()
    expect(manager.getConnectionInfo('remote').state).toBe('needs_credential')
    await manager.close()
  })

  it('retries transient HTTP errors and reports the status of a failed connect', async () => {
    setMcpPlaceholderValues('remote', { TOKEN: 't' }, { dir })
    const manager = managerFor([remote()])
    failuresLeft = 2
    await manager.connect('remote')
    expect(manager.getConnectionInfo('remote').state).toBe('connected')
    await manager.close()

    const failing = managerFor([remote()])
    failuresLeft = 100
    failStatus = 401
    await expect(failing.connect('remote')).rejects.toThrow(/401/)
    expect(failing.getConnectionInfo('remote')).toMatchObject({ state: 'failed', error: expect.stringContaining('401') })
    await failing.close()
  })
})
