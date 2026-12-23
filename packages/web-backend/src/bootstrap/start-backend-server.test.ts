import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initDatabase, TaskStore, TOOL_NAMES_FORMAT_VERSION } from '@axiom/core'
import { generateAccessToken } from '../auth.js'
import { startBackendServer } from './start-backend-server.js'

describe('backend bootstrap composition root', () => {
  let previousDataDir: string | undefined
  let tempDataDir: string
  let started: Awaited<ReturnType<typeof startBackendServer>> | null = null

  beforeEach(() => {
    previousDataDir = process.env.DATA_DIR
    tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-bootstrap-'))
    process.env.DATA_DIR = tempDataDir
  })

  afterEach(async () => {
    if (started) {
      await started.stop()
      started = null
    }

    fs.rmSync(tempDataDir, { recursive: true, force: true })
    if (previousDataDir === undefined) {
      delete process.env.DATA_DIR
    } else {
      process.env.DATA_DIR = previousDataDir
    }
  })

  it('starts app/server/realtime boundaries and stops cleanly', async () => {
    started = await startBackendServer({
      host: '127.0.0.1',
      port: 0,
      installSignalHandlers: false,
    })

    const baseUrl = `http://127.0.0.1:${started.port}`
    const healthRes = await fetch(`${baseUrl}/health`)
    const healthBody = (await healthRes.json()) as { status: string }
    expect(healthRes.status).toBe(200)
    expect(healthBody.status).toBe('ok')

    const token = generateAccessToken({ userId: 1, username: 'admin', role: 'admin' })
    const authMessage = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${started!.port}/ws/chat?token=${token}`)

      ws.on('message', (data) => {
        resolve(JSON.parse(data.toString()) as Record<string, unknown>)
        ws.close()
      })
      ws.on('error', reject)
    })

    expect(authMessage.type).toBe('system')
    expect(authMessage.text).toBe('Authenticated')

    await started.stop()
    started = null

    await expect(fetch(`${baseUrl}/health`)).rejects.toThrow()
  })

  it('resumes interrupted tasks with their restrictions and fails interrupted cronjob runs', async () => {
    const requestedTools: string[][] = []
    const llm = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const { tools } = JSON.parse(body) as { tools?: { function: { name: string } }[] }
        if (tools?.length) requestedTools.push(tools.map(tool => tool.function.name))
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const choice = { index: 0, delta: { role: 'assistant', content: 'STATUS: completed\nSUMMARY: Recovered' }, finish_reason: 'stop' }
        res.end(`data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', model: 'm', choices: [choice] })}\n\ndata: [DONE]\n\n`)
      })
    })
    await new Promise<void>(resolve => llm.listen(0, '127.0.0.1', resolve))

    try {
      const provider = {
        id: 'gateway', name: 'Gateway', type: 'openai-completions', providerType: 'custom-openai-completions',
        provider: 'custom-openai-completions', baseUrl: `http://127.0.0.1:${(llm.address() as { port: number }).port}/v1`,
        apiKey: 'dummy', authMethod: 'api-key', enabledModels: ['m'], models: [{ id: 'm', contextWindow: 200_000, maxTokens: 4096 }],
      }
      fs.mkdirSync(path.join(tempDataDir, 'config'), { recursive: true })
      fs.writeFileSync(path.join(tempDataDir, 'config', 'providers.json'), JSON.stringify({ activeProvider: 'gateway', activeModel: 'm', providers: [provider] }))

      const db = initDatabase()
      db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')").run()
      const store = new TaskStore(db)
      const interrupted = store.create({ name: 'Release', prompt: 'p', triggerType: 'agent', provider: 'Gateway', model: 'm', ownerUserId: 1 })
      store.saveRunConfig(interrupted.id, {
        providerId: 'gateway',
        overrides: { toolsOverride: '["email_send","shell"]', toolsOverrideVersion: TOOL_NAMES_FORMAT_VERSION },
      })
      const cronRun = store.create({ name: 'Digest', prompt: 'p', triggerType: 'cronjob', sessionId: 'cron-session', ownerUserId: 1 })

      started = await startBackendServer({ host: '127.0.0.1', port: 0, installSignalHandlers: false })

      await vi.waitFor(() => {
        const resumed = store.list().find(task => task.name === 'Release (resumed)')
        expect(resumed).toMatchObject({ status: 'completed', resultSummary: 'Recovered' })
      }, { timeout: 10_000 })
      expect(store.getById(interrupted.id)!.status).toBe('failed')
      const taskTools = requestedTools.find(tools => tools.includes('task_read') && !tools.includes('shell'))
      expect(taskTools).toContain('file_read')

      expect(store.getById(cronRun.id)!.status).toBe('failed')
      const notice = db.prepare("SELECT content FROM chat_messages WHERE role = 'system' AND content LIKE '%Digest%'").get() as { content: string }
      expect(notice.content).toContain('Interrupted by a server restart')
      db.close()
    } finally {
      await new Promise(resolve => llm.close(resolve))
    }
  }, 20_000)
})
