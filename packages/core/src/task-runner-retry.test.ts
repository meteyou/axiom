import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { SUMMARIZATION_SYSTEM_PROMPT } from './compaction.js'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import type { CreateTaskInput, Task } from './task-store.js'
import { TaskRunner } from './task-runner.js'
import { TaskEventBus } from './task-event-bus.js'
import { SessionManager } from './session-manager.js'
import type { ProviderConfig } from './provider-config.js'

const faux = vi.hoisted(() => ({
  core: null as ReturnType<typeof createFauxCore> | null,
}))

vi.mock('./provider-config.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    buildStreamFn: vi.fn(() => (...args: Parameters<ReturnType<typeof createFauxCore>['streamSimple']>) =>
      faux.core!.streamSimple(...args)),
  }
})

const provider: ProviderConfig = {
  id: 'faux-provider-id',
  name: 'faux-provider',
  type: 'openai',
  providerType: 'openai',
  provider: 'openai',
  baseUrl: 'http://localhost:1234',
  apiKey: 'test-key',
  enabledModels: ['faux-model'],
  models: [],
  status: 'connected',
  authMethod: 'api-key',
}

const DROPPED = 'terminated: other side closed (UND_ERR_SOCKET)'
const LONG_BACKOFF_MS = 60_000

type Answer = AssistantMessage | ((signal: AbortSignal) => Promise<AssistantMessage>)

const finish = () => fauxAssistantMessage('STATUS: completed\nSUMMARY: Report written')
const callTool = (id: string) => fauxAssistantMessage(fauxToolCall('push', {}, { id }), { stopReason: 'toolUse' })
const drop = (partial = 'Partial answ') => fauxAssistantMessage(partial, { stopReason: 'error', errorMessage: DROPPED })

/** A provider that never answers; the request only ends when it is cancelled. */
const silence = (signal: AbortSignal) => new Promise<AssistantMessage>((resolve) => {
  signal.addEventListener('abort', () => resolve(finish()), { once: true })
})

function isSummaryRequest(context: TranscriptContext): boolean {
  const first = context.messages[0] as { role: string; content: unknown }
  return first?.role === 'system' && first.content === SUMMARIZATION_SYSTEM_PROMPT
}

describe('TaskRunner provider retry', () => {
  let db: Database
  let dataDir: string
  let store: TaskStore
  let runner: TaskRunner
  let bus: TaskEventBus
  let requests: TranscriptContext[]
  let completions: string[]
  let runTool: ReturnType<typeof vi.fn<() => Promise<string>>>

  function writeSettings(settings: Record<string, unknown>): void {
    fs.mkdirSync(path.join(dataDir, 'config'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'config', 'settings.json'), JSON.stringify(settings))
  }

  function answerWith(answers: Answer[], options: { contextWindow?: number; summary?: Answer } = {}): void {
    const pending = [...answers]
    faux.core = createFauxCore({ models: [{ id: 'faux-model', contextWindow: options.contextWindow ?? 128_000, maxTokens: 4_000 }] })
    faux.core.setResponses(Array.from({ length: 50 }, () => async (context: TranscriptContext, streamOptions?: { signal?: AbortSignal }) => {
      const isSummary = isSummaryRequest(context)
      if (!isSummary) requests.push({ ...context, messages: [...context.messages] })
      const answer = isSummary ? options.summary : pending.shift()
      if (!answer) throw new Error('Unexpected model request')
      return typeof answer === 'function' ? answer(streamOptions!.signal!) : answer
    }))
  }

  async function startTask(input: Partial<CreateTaskInput> = {}): Promise<Task> {
    const task = store.create({ name: 'Report', prompt: 'Write the report.', triggerType: 'agent', ...input })
    await runner.startTask(task, provider)
    return task
  }

  async function runTask(): Promise<Task> {
    const task = await startTask()
    await vi.waitFor(() => expect(store.getById(task.id)!.status).not.toBe('running'), { timeout: 5_000 })
    return store.getById(task.id)!
  }

  const retryNotices = (taskId: string) => bus.getBacklog(taskId)
    .filter(event => event.type === 'status_change' && event.status === 'running')
    .map(event => event.statusMessage!)

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-task-retry-'))
    vi.stubEnv('DATA_DIR', dataDir)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeSettings({ retry: { baseDelayMs: 1 } })
    db = initDatabase(path.join(dataDir, 'test.db'))
    store = new TaskStore(db)
    bus = new TaskEventBus()
    requests = []
    completions = []
    runTool = vi.fn(async () => 'pushed')
    const push: AgentTool = {
      name: 'push',
      label: 'push',
      description: 'Push',
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: await runTool() }], details: {} }),
    }
    runner = new TaskRunner({
      db,
      buildModel: () => faux.core!.getModel(),
      getApiKey: async () => 'test-key',
      tools: [push],
      onTaskComplete: (taskId) => { completions.push(taskId) },
      sessionManager: new SessionManager({ db }),
      taskEventBus: bus,
    })
  })

  afterEach(() => {
    runner.dispose()
    db.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    faux.core = null
  })

  it('repeats a dropped request without repeating tool calls or keeping the partial answer', async () => {
    answerWith([callTool('call-1'), drop(), finish()])

    const task = await runTask()

    expect(task).toMatchObject({ status: 'completed', resultSummary: 'Report written', toolCallCount: 1 })
    expect(runTool).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(3)
    expect(requests[2].messages).toEqual(requests[1].messages)
    expect(retryNotices(task.id)).toEqual([expect.stringContaining('retrying (1/3)')])

    const history = db.prepare("SELECT content FROM chat_messages WHERE session_id = ? AND role = 'assistant'").all(task.sessionId)
    expect(history).toEqual([{ content: 'STATUS: completed\nSUMMARY: Report written' }])

    const usage = db.prepare(`
      SELECT COUNT(*) AS requests, SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion, SUM(cache_read) AS cacheRead
      FROM token_usage WHERE session_id = ?
    `).get(task.sessionId)
    expect(usage).toEqual({ requests: 3, prompt: task.promptTokens, completion: task.completionTokens, cacheRead: task.cacheRead })
  })

  it('does not execute a tool call from a response that was cut off', async () => {
    const cutOff = fauxAssistantMessage([fauxText('Pushing'), fauxToolCall('push', {}, { id: 'cut' })], { stopReason: 'error', errorMessage: DROPPED })
    answerWith([cutOff, callTool('call-1'), finish()])

    expect(await runTask()).toMatchObject({ status: 'completed', toolCallCount: 1 })
    expect(runTool).toHaveBeenCalledOnce()
  })

  it.each([
    '401 {"error":{"message":"Invalid API key"}}',
    '429 insufficient_quota',
  ])('fails at once on a lasting error: %s', async (errorMessage) => {
    answerWith([fauxAssistantMessage('', { stopReason: 'error', errorMessage })])

    expect(await runTask()).toMatchObject({ status: 'failed', errorMessage: `Final turn failed: ${errorMessage}` })
    expect(requests).toHaveLength(1)
  })

  it('gives up after the configured number of retries', async () => {
    writeSettings({ retry: { baseDelayMs: 1, maxRetries: 2 } })
    answerWith([drop(), drop(), drop(), finish()])

    const task = await runTask()

    expect(task).toMatchObject({ status: 'failed', errorMessage: `Final turn failed: ${DROPPED}` })
    expect(requests).toHaveLength(3)
    expect(completions).toEqual([task.id])
  })

  it('does not retry when automatic retries are switched off', async () => {
    writeSettings({ retry: { enabled: false } })
    answerWith([drop(), finish()])

    expect(await runTask()).toMatchObject({ status: 'failed' })
    expect(requests).toHaveLength(1)
  })

  it('counts consecutive failures only', async () => {
    writeSettings({ retry: { baseDelayMs: 1, maxRetries: 1 } })
    answerWith([drop(), callTool('call-1'), drop(), callTool('call-2'), drop(), finish()])

    expect(await runTask()).toMatchObject({ status: 'completed', toolCallCount: 2 })
    expect(runTool).toHaveBeenCalledTimes(2)
  })

  it('stops at once when killed during the backoff', async () => {
    writeSettings({ retry: { baseDelayMs: LONG_BACKOFF_MS } })
    answerWith([drop(), finish()])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      const task = await startTask()
      await vi.advanceTimersByTimeAsync(LONG_BACKOFF_MS / 2)
      expect(retryNotices(task.id)).toHaveLength(1)

      runner.abortTask(task.id, 'Killed')
      expect(store.getById(task.id)).toMatchObject({ status: 'failed', errorMessage: 'Killed' })
      await vi.advanceTimersByTimeAsync(LONG_BACKOFF_MS * 2)
      expect(store.getById(task.id)).toMatchObject({ status: 'failed', errorMessage: 'Killed' })
      expect(completions).toEqual([task.id])
    } finally {
      vi.useRealTimers()
    }
    expect(requests).toHaveLength(1)
  })

  it('enforces the max duration during the backoff', async () => {
    writeSettings({ retry: { baseDelayMs: LONG_BACKOFF_MS * 5 } })
    answerWith([drop(), finish()])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      const task = await startTask({ maxDurationMinutes: 1 })
      await vi.advanceTimersByTimeAsync(59_000)
      expect(retryNotices(task.id)).toHaveLength(1)
      expect(store.getById(task.id)!.status).toBe('running')

      await vi.advanceTimersByTimeAsync(LONG_BACKOFF_MS * 10)
      expect(store.getById(task.id)).toMatchObject({ status: 'failed', errorMessage: 'Max duration exceeded' })
      expect(completions).toEqual([task.id])
    } finally {
      vi.useRealTimers()
    }
    expect(requests).toHaveLength(1)
  })

  it('cancels and repeats a request the provider stopped answering', async () => {
    writeSettings({ retry: { baseDelayMs: 1 }, watchdog: { stallWarnMs: 20, stallAbortMs: 60 } })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    answerWith([callTool('call-1'), silence, finish()])

    expect(await runTask()).toMatchObject({ status: 'completed', toolCallCount: 1 })
    expect(requests).toHaveLength(3)
    expect(runTool).toHaveBeenCalledOnce()
  })

  it('names the silent provider when the retries are used up', async () => {
    writeSettings({ retry: { maxRetries: 0 }, watchdog: { stallWarnMs: 20, stallAbortMs: 60 } })
    answerWith([silence])

    expect((await runTask()).errorMessage).toContain('Provider stopped responding')
  })

  it('does not mistake a slow tool for a silent provider', async () => {
    writeSettings({ watchdog: { stallWarnMs: 20, stallAbortMs: 60 } })
    runTool.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve('pushed'), 200)))
    answerWith([callTool('call-1'), finish()])

    expect(await runTask()).toMatchObject({ status: 'completed' })
    expect(requests).toHaveLength(2)
  })

  it('does not mistake a slow compaction for a silent provider', async () => {
    writeSettings({ compaction: { keepRecentTokens: 1_500 } })
    runTool.mockResolvedValue('p'.repeat(40_000))
    const slowSummary = () => new Promise<AssistantMessage>((resolve) => {
      setTimeout(() => resolve(fauxAssistantMessage('## Goal\n- Report')), 150_000)
    })
    answerWith([callTool('call-1'), callTool('call-2'), finish()], { contextWindow: 26_000, summary: slowSummary })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    try {
      const task = await startTask()
      await vi.advanceTimersByTimeAsync(400_000)
      expect(store.getById(task.id)).toMatchObject({ status: 'completed' })
    } finally {
      vi.useRealTimers()
    }
    expect(bus.getBacklog(completions[0]).some(event => event.compaction?.status === 'completed')).toBe(true)
    expect(requests).toHaveLength(3)
  })

  it('does not continue a task that was killed while compacting after an overflow', async () => {
    const overflow = fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'prompt is too long: 210000 tokens > 200000 maximum' })
    runTool.mockResolvedValue('p'.repeat(4_000))
    writeSettings({ compaction: { keepRecentTokens: 100 } })
    answerWith([callTool('call-1'), callTool('call-2'), overflow, finish()], { summary: silence })
    const task = await startTask()
    await vi.waitFor(() => expect(bus.getBacklog(task.id).some(event => event.type === 'compaction')).toBe(true))

    runner.abortTask(task.id, 'Killed')
    await vi.waitFor(() => expect(bus.getBacklog(task.id).some(event => event.compaction?.status === 'failed')).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(requests).toHaveLength(3)
    expect(store.getById(task.id)).toMatchObject({ status: 'failed', errorMessage: 'Killed' })
    expect(completions).toEqual([task.id])
  })
})
