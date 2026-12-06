import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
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
import { deleteMcpServer, loadMcpServers, parseMcpServers, saveMcpStdioServer, setMcpServerEnabled } from './mcp-config.js'
import type { McpServerEntry } from './mcp-config.js'
import { createMcpScriptToolSource } from './mcp-tools.js'
import { initDatabase } from './database.js'

interface FakeTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  call: (args: Record<string, unknown>) => { content: { type: 'text'; text: string }[]; isError?: boolean; structuredContent?: unknown }
}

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
        ? tool.call((msg.params?.arguments ?? {}) as Record<string, unknown>)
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

function stdio(name: string, extra: Partial<McpServerEntry> = {}): McpServerEntry {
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
        remote: { url: 'https://example.com/mcp' },
        broken: { args: [] },
        'my-srv': { command: 'a' },
        my_srv: { command: 'b' },
      },
    }, { warn })
    expect(entries.map(e => e.name)).toEqual(['files', 'off', 'my-srv'])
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
    saveMcpStdioServer('a-2', input, { previousName: 'a', configDir: dir })
    setMcpServerEnabled('b', false, { configDir: dir })
    let raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
    expect(raw.custom).toBe(1)
    expect(raw.mcpServers).toEqual({ 'a-2': { command: 'z', note: 'keep', args: ['--v'], env: { K: 'v' }, enabled: true }, b: { command: 'y', extra: true, enabled: false } })
    expect(() => saveMcpStdioServer('a_2', input, { configDir: dir })).toThrow(/only in "-" and "_"/)
    expect(() => saveMcpStdioServer('bad name', input, { configDir: dir })).toThrow(/invalid server name/)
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
})
