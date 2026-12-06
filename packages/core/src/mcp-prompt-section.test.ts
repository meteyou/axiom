import { afterEach, describe, expect, it } from 'vitest'
import { McpConnectionManager, setMcpConnectionManager } from './mcp-connection-manager.js'
import type { McpServerEntry } from './mcp-config.js'
import {
  buildMcpServersSection,
  listMcpServersForPrompt,
  MCP_SERVER_DESCRIPTION_MAX_CHARS,
  MCP_SERVERS_SECTION_MAX_CHARS,
} from './mcp-prompt-section.js'

const stdio = (name: string, extra: Partial<McpServerEntry> = {}): McpServerEntry =>
  ({ name, kind: 'stdio', command: 'x', args: [], env: {}, enabled: true, ...extra }) as McpServerEntry

describe('buildMcpServersSection', () => {
  it('is absent without servers', () => {
    expect(buildMcpServersSection([])).toBeNull()
  })

  it('lists each server by namespace with its description', () => {
    const section = buildMcpServersSection([{ name: 'git-hub', description: 'GitHub issues' }, { name: 'notes' }])!
    expect(section.startsWith('<mcp_servers>\n')).toBe(true)
    expect(section.endsWith('</mcp_servers>')).toBe(true)
    expect(section).toContain('searchTools(')
    expect(section).toContain('codemode')
    expect(section).toContain('\n- mcp__git_hub: GitHub issues\n')
    expect(section).toContain('\n- mcp__notes\n')
  })

  it('cuts descriptions at the per-server limit', () => {
    const section = buildMcpServersSection([{ name: 'a', description: 'x'.repeat(1000) }])!
    const line = section.split('\n').find(l => l.startsWith('- mcp__a: '))!
    expect(line.length - '- mcp__a: '.length).toBe(MCP_SERVER_DESCRIPTION_MAX_CHARS)
  })

  it('keeps the section within the total limit and counts the servers left out', () => {
    const servers = Array.from({ length: 40 }, (_, i) => ({ name: `server${i}`, description: 'd'.repeat(300) }))
    const section = buildMcpServersSection(servers)!
    expect(section.length).toBeLessThanOrEqual(MCP_SERVERS_SECTION_MAX_CHARS)
    const listed = section.split('\n').filter(l => /^- mcp__server\d+:/.test(l)).length
    expect(listed).toBeGreaterThan(0)
    expect(section).toContain(`and ${40 - listed} more MCP servers not listed`)
  })
})

describe('listMcpServersForPrompt', () => {
  afterEach(() => setMcpConnectionManager(null))

  it('lists enabled servers with a complete credential only', () => {
    setMcpConnectionManager(new McpConnectionManager({
      loadServers: () => [
        stdio('github', { description: 'GitHub' }),
        stdio('off', { enabled: false }),
        stdio('secret', { env: { TOKEN: '${TOKEN}' } }),
      ],
      resolveCredential: server => {
        const missing = server.name === 'secret' ? ['TOKEN'] : []
        return { complete: missing.length === 0, missing, values: {} }
      },
    }))
    expect(listMcpServersForPrompt()).toEqual([{ name: 'github', description: 'GitHub' }])
  })
})
