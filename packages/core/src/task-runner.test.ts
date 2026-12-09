import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDatabase } from './database.js'
import { TaskStore } from './task-store.js'
import { TaskToolJournal } from './task-tool-journal.js'
import { TaskRunner, formatTaskInjection, parseTaskTimestampMs } from './task-runner.js'
import type { TaskRunnerOptions, TaskOverrides } from './task-runner.js'
import type { Database } from './database.js'
import type { ProviderConfig } from './provider-config.js'
import { Agent as MockedAgent } from '@earendil-works/pi-agent-core'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from 'typebox'
import { TaskEventBus } from './task-event-bus.js'
import type { TaskEvent } from './task-event-bus.js'
import type { LoopDetectionConfig } from './loop-detection.js'
import { SessionManager } from './session-manager.js'
import { releaseProviderSession } from './pi-models.js'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import type { JsonRpcMessage } from '@earendil-works/pi-mcp'
import { McpConnectionManager, setMcpConnectionManager } from './mcp-connection-manager.js'
import type { McpServerEntry } from './mcp-config.js'
import { resolveMcpCredential, setMcpOwnerStoreLookup, setMcpPlaceholderValues } from './mcp-credential-store.js'

// Mock estimateCost to avoid needing a real model
vi.mock('./provider-config.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    estimateCost: vi.fn(() => 0.001),
  }
})

vi.mock('./pi-models.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    releaseProviderSession: vi.fn(),
  }
})

interface CapturedAgentOptions {
  getApiKey?: () => unknown
  sessionId?: string
}
interface AgentOptionsBox {
  value: CapturedAgentOptions | null
}
const lastAgentOptions: AgentOptionsBox = { value: null }
function recordAgentOptions(options: CapturedAgentOptions): void {
  lastAgentOptions.value = options
}
function resetAgentOptions(): void {
  lastAgentOptions.value = null
}
function getCapturedAgentOptions(): CapturedAgentOptions {
  const v = lastAgentOptions.value
  if (!v) throw new Error('Agent options not captured')
  return v
}

// Mock the PiAgent to avoid actual LLM calls. Everything else in the module
// (e.g. runToolCall, which the codemode tool uses for nested calls) stays real.
vi.mock('@earendil-works/pi-agent-core', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    Agent: vi.fn().mockImplementation((options: CapturedAgentOptions) => {
      recordAgentOptions(options)
      let subscribeFn: ((event: unknown) => void) | null = null
      const messages: unknown[] = []

      return {
        subscribe: vi.fn((fn: (event: unknown) => void) => {
          subscribeFn = fn
          return () => { subscribeFn = null }
        }),
        prompt: vi.fn(async () => {
          // Simulate a successful completion with assistant message
          if (subscribeFn) {
            subscribeFn({
              type: 'message_end',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Task done successfully' }],
                provider: 'test-provider',
                model: 'test-model',
                usage: {
                  input: 100,
                  output: 50,
                  cacheRead: 0,
                  cacheWrite: 0,
                  cost: { total: 0.001 },
                },
              },
            })
            subscribeFn({
              type: 'agent_end',
              messages: [],
            })
          }
          // Add message to state
          messages.push({
            role: 'assistant',
            content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Task done successfully' }],
          })
        }),
        abort: vi.fn(),
        state: {
          get messages() { return messages },
        },
      }
    }),
  }
})
const mockProvider: ProviderConfig = {
  id: 'test-provider-id',
  name: 'test-provider',
  type: 'openai',
  providerType: 'openai',
  provider: 'openai',
  baseUrl: 'http://localhost:1234',
  apiKey: 'test-key',
  enabledModels: ['test-model'],
  models: [],
  status: 'connected',
  authMethod: 'api-key',
}

describe('TaskRunner', () => {
  let db: Database
  let store: TaskStore
  let runner: TaskRunner
  let sessionManager: SessionManager
  const tmpFiles: string[] = []
  let onTaskCompleteCalls: { taskId: string; injection: string }[] = []
  let onTaskPausedCalls: { taskId: string; injection: string }[] = []

  function tmpDbPath(): string {
    const p = path.join(os.tmpdir(), `axiom-runner-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    tmpFiles.push(p)
    return p
  }

  beforeEach(() => {
    db = initDatabase(tmpDbPath())
    store = new TaskStore(db)
    sessionManager = new SessionManager({ db })
    onTaskCompleteCalls = []
    onTaskPausedCalls = []

    const options: TaskRunnerOptions = {
      db,
      buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
      getApiKey: async () => 'test-key',
      tools: [],
      memoryDir: undefined,
      onTaskComplete: (taskId: string, injection: string) => {
        onTaskCompleteCalls.push({ taskId, injection })
      },
      onTaskPaused: (taskId: string, injection: string) => {
        onTaskPausedCalls.push({ taskId, injection })
      },
      sessionManager,
    }

    runner = new TaskRunner(options)
  })

  afterEach(() => {
    runner.dispose()
    db.close()
    for (const f of tmpFiles) {
      try { fs.unlinkSync(f) } catch { /* ignore */ }
    }
    tmpFiles.length = 0
  })

  describe('task lifecycle: create → run → complete', () => {
    it('starts a task and marks it as completed', async () => {
      const task = store.create({
        name: 'Test Task',
        prompt: 'Build something',
        triggerType: 'agent',
        sessionId: 'task-session-1',
      })

      await runner.startTask(task, mockProvider)

      // Wait for async processing
      await new Promise(resolve => setTimeout(resolve, 100))

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('completed')
      expect(updated.resultStatus).toBe('completed')
      expect(updated.resultSummary).toBe('Task done successfully')
      expect(updated.startedAt).toBeTruthy()
      expect(updated.completedAt).toBeTruthy()
      expect(updated.provider).toBe('test-provider')
      expect(updated.model).toBe('test-model')
    })

    it('passes the task session id to the pi agent for provider prompt caching', async () => {
      resetAgentOptions()
      const task = store.create({
        name: 'Cache Key Task',
        prompt: 'Do work',
        triggerType: 'agent',
        sessionId: 'task-cache-session',
      })

      await runner.startTask(task, mockProvider)

      expect(getCapturedAgentOptions().sessionId).toBe('task-cache-session')
      expect(getCapturedAgentOptions().sessionId).toBe(task.sessionId)
    })

    it('passes a freshly created task session id to the pi agent', async () => {
      resetAgentOptions()
      const task = store.create({
        name: 'Fresh Session Task',
        prompt: 'Do work',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)

      expect(task.sessionId).toBeTruthy()
      expect(getCapturedAgentOptions().sessionId).toBe(task.sessionId)
    })

    it('calls onTaskComplete with injection message', async () => {
      const task = store.create({
        name: 'Notify Task',
        prompt: 'Do work',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(onTaskCompleteCalls).toHaveLength(1)
      expect(onTaskCompleteCalls[0].taskId).toBe(task.id)
      expect(onTaskCompleteCalls[0].injection).toContain('<task_injection')
      expect(onTaskCompleteCalls[0].injection).toContain('task_name="Notify Task"')
      expect(onTaskCompleteCalls[0].injection).toContain('status="completed"')
    })

    it('tracks token usage', async () => {
      const task = store.create({
        name: 'Token Task',
        prompt: 'Count tokens',
        triggerType: 'agent',
        sessionId: 'task-token-session',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      const updated = store.getById(task.id)!
      expect(updated.promptTokens).toBe(100)
      expect(updated.completionTokens).toBe(50)
      expect(updated.estimatedCost).toBeGreaterThan(0)

      // Check that token usage was logged to the token_usage table
      const tokenRows = db.prepare('SELECT * FROM token_usage WHERE session_id = ?').all('task-token-session') as Array<Record<string, unknown>>
      expect(tokenRows.length).toBeGreaterThan(0)
      expect(tokenRows[0].prompt_tokens).toBe(100)
      expect(tokenRows[0].completion_tokens).toBe(50)
    })
  })

  describe('task lifecycle: create → run → fail', () => {
    it('marks task as failed when agent throws', async () => {
      // Override mock to throw
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            throw new Error('LLM API error')
          }),
          abort: vi.fn(),
          state: { messages: [] },
        }
      })

      const task = store.create({
        name: 'Fail Task',
        prompt: 'This will fail',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.resultStatus).toBe('failed')
      expect(updated.errorMessage).toBe('LLM API error')
      expect(updated.completedAt).toBeTruthy()

      // Should still call onTaskComplete
      expect(onTaskCompleteCalls).toHaveLength(1)
      expect(onTaskCompleteCalls[0].injection).toContain('status="failed"')
    })
  })

  describe('final turn without an answer', () => {
    async function nextAgentFinalMessage(finalMessage: Record<string, unknown>): Promise<void> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const messages: unknown[] = []
      vi.mocked(Agent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(async () => { messages.push(finalMessage) }),
        abort: vi.fn(),
        state: {
          messages,
          model: { id: 'Qwen3.8-27B-FP8', contextWindow: 128000, maxTokens: 16384 },
        },
      }))
    }

    async function runTaskToEnd(name: string) {
      const task = store.create({ name, prompt: 'Do work', triggerType: 'agent' })
      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))
      return store.getById(task.id)!
    }

    // What pi-ai builds from a Qwen3.8-27B-FP8 stream (OpenAI-compatible endpoint) when the request is
    // clamped to max_tokens=1 near the context window: one reasoning_content
    // token, finish_reason "length", no content.
    const outputLimitHitWhileThinking = {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'The', thinkingSignature: 'reasoning_content' }],
      stopReason: 'length',
      usage: { input: 44802, output: 1, cacheRead: 116800, cacheWrite: 0 },
    }

    it('fails the task when the output token limit is hit before any answer text', async () => {
      await nextAgentFinalMessage(outputLimitHitWhileThinking)

      const updated = await runTaskToEnd('Truncated Task')

      expect(updated.status).toBe('failed')
      expect(updated.resultStatus).toBe('failed')
      expect(updated.errorMessage).toContain('output token limit')
      expect(updated.errorMessage).toContain('128000')
      expect(onTaskCompleteCalls[0].injection).toContain('status="failed"')
    })

    it('keeps a truncated answer when the output token limit is hit mid-answer', async () => {
      await nextAgentFinalMessage({
        ...outputLimitHitWhileThinking,
        content: [
          { type: 'thinking', thinking: 'Writing the report.' },
          { type: 'text', text: 'STATUS: completed\nSUMMARY: Partial report' },
        ],
      })

      const updated = await runTaskToEnd('Long Report Task')

      expect(updated.status).toBe('completed')
      expect(updated.resultSummary).toBe('Partial report')
    })

    it('fails the task with the provider error when the final turn errored', async () => {
      await nextAgentFinalMessage({
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Let me check the frontend' }],
        stopReason: 'error',
        errorMessage: '502 Bad Gateway',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })

      const updated = await runTaskToEnd('Provider Error Task')

      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toContain('502 Bad Gateway')
    })

    // Reasoning models behind OpenAI-compatible endpoints sometimes stream only
    // reasoning_content and then finish with finish_reason "stop".
    const stoppedAfterThinkingOnly = {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'The report is ready.', thinkingSignature: 'reasoning_content' }],
      stopReason: 'stop',
      usage: { input: 30000, output: 412, cacheRead: 0, cacheWrite: 0 },
    }

    it('fails the task when the final turn stopped with only thinking', async () => {
      await nextAgentFinalMessage(stoppedAfterThinkingOnly)

      const updated = await runTaskToEnd('Thinking Only Task')

      expect(updated.status).toBe('failed')
      expect(updated.resultStatus).toBe('failed')
      expect(updated.errorMessage).toBe(
        'Model Qwen3.8-27B-FP8 ended its final turn without an answer (stop reason: stop, 412 output tokens).',
      )
      expect(onTaskCompleteCalls[0].injection).toContain('status="failed"')
    })

    it('fails the task when the final turn stopped with whitespace-only text', async () => {
      await nextAgentFinalMessage({
        ...stoppedAfterThinkingOnly,
        content: [
          { type: 'thinking', thinking: 'Done.' },
          { type: 'text', text: '\n  \n' },
        ],
      })

      const updated = await runTaskToEnd('Whitespace Answer Task')

      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toContain('ended its final turn without an answer')
    })

    it('fails the task when the run produced no assistant message', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      vi.mocked(Agent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(async () => {}),
        abort: vi.fn(),
        state: { messages: [] },
      }))

      const updated = await runTaskToEnd('Silent Run Task')

      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toBe('The run produced no assistant response.')
    })

    it('fails a resumed task whose final turn stopped with only thinking', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const messages: unknown[] = []
      vi.mocked(Agent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(async () => {
          messages.push(messages.length === 0
            ? { role: 'assistant', content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: Which branch?' }], stopReason: 'stop' }
            : stoppedAfterThinkingOnly)
        }),
        abort: vi.fn(),
        state: {
          messages,
          model: { id: 'Qwen3.8-27B-FP8', contextWindow: 128000, maxTokens: 16384 },
        },
      }))
      const task = store.create({ name: 'Resumed Thinking Only Task', prompt: 'Do work', triggerType: 'agent' })
      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(store.getById(task.id)!.status).toBe('paused')

      await runner.resumeTask(task.id, 'Use main')
      await new Promise(resolve => setTimeout(resolve, 50))

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toContain('ended its final turn without an answer (stop reason: stop')
    })

    it('completes the task when the final turn stopped with answer text', async () => {
      await nextAgentFinalMessage({
        ...stoppedAfterThinkingOnly,
        content: [
          { type: 'thinking', thinking: 'The report is ready.' },
          { type: 'text', text: 'STATUS: completed\nSUMMARY: Report attached' },
        ],
      })

      const updated = await runTaskToEnd('Answered Task')

      expect(updated.status).toBe('completed')
      expect(updated.resultSummary).toBe('Report attached')
    })

    it('does not overwrite an aborted task once the agent run settles', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      let resolvePrompt: (() => void) | null = null
      vi.mocked(Agent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(() => new Promise<void>((resolve) => { resolvePrompt = resolve })),
        abort: vi.fn(() => resolvePrompt?.()),
        state: { messages: [] },
      }))
      const task = store.create({ name: 'Timeout Task', prompt: 'Do work', triggerType: 'agent' })
      await runner.startTask(task, mockProvider)

      runner.abortTask(task.id, 'Max duration exceeded')
      await new Promise(resolve => setTimeout(resolve, 50))

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.resultSummary).toBe('Max duration exceeded')
      expect(onTaskCompleteCalls).toHaveLength(1)
    })
  })

  describe('max duration timeout', () => {
    it('aborts task via abortTask method', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let resolvePrompt: (() => void) | null = null
      let abortCalled = false
      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(() => new Promise<void>((resolve) => {
            resolvePrompt = resolve
          })),
          abort: vi.fn(() => {
            abortCalled = true
            // When abort is called, resolve the promise so runTaskAsync catches the error
            if (resolvePrompt) resolvePrompt()
          }),
          state: { messages: [] },
        }
      })

      const task = store.create({
        name: 'Timeout Task',
        prompt: 'Long running task',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)

      // Task should be running (prompt is blocked)
      expect(runner.isRunning(task.id)).toBe(true)

      // Abort it (simulates what timeout would do)
      runner.abortTask(task.id, 'Max duration exceeded')

      // abortTask updates the DB synchronously
      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toBe('Max duration exceeded')
      expect(runner.isRunning(task.id)).toBe(false)
      expect(abortCalled).toBe(true)
    })
  })

  describe('provider session release', () => {
    beforeEach(() => {
      vi.mocked(releaseProviderSession).mockClear()
    })

    async function nextAgentPrompt(prompt: () => Promise<void>, abort: () => void = () => {}): Promise<void> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      vi.mocked(Agent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(() => ({
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(prompt),
        abort: vi.fn(abort),
        state: { messages: [] },
      }))
    }

    function createTask(sessionId: string) {
      return store.create({ name: 'Release Task', prompt: 'Do work', triggerType: 'agent', sessionId })
    }

    it('releases the task session when the task completes', async () => {
      const task = createTask('release-success')
      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(store.getById(task.id)!.status).toBe('completed')
      expect(releaseProviderSession).toHaveBeenCalledWith('release-success')
    })

    it('releases the task session when the task fails', async () => {
      await nextAgentPrompt(async () => { throw new Error('LLM API error') })
      const task = createTask('release-failure')
      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(store.getById(task.id)!.status).toBe('failed')
      expect(releaseProviderSession).toHaveBeenCalledWith('release-failure')
    })

    it('releases the task session when the task is aborted', async () => {
      let resolvePrompt: (() => void) | null = null
      await nextAgentPrompt(
        () => new Promise<void>((resolve) => { resolvePrompt = resolve }),
        () => resolvePrompt?.(),
      )
      const task = createTask('release-abort')
      await runner.startTask(task, mockProvider)
      expect(releaseProviderSession).not.toHaveBeenCalled()

      runner.abortTask(task.id, 'Aborted by user')

      expect(releaseProviderSession).toHaveBeenCalledWith('release-abort')
    })

    it('releases running task sessions on dispose', async () => {
      await nextAgentPrompt(() => new Promise<void>(() => {}))
      const task = createTask('release-dispose')
      await runner.startTask(task, mockProvider)

      runner.dispose()

      expect(releaseProviderSession).toHaveBeenCalledWith('release-dispose')
    })
  })

  describe('formatTaskInjection', () => {
    it('formats a completed task injection correctly', () => {
      const task = store.create({
        name: 'Format Test',
        prompt: 'test',
        triggerType: 'agent',
      })
      store.update(task.id, {
        resultStatus: 'completed',
        resultSummary: 'Built the app successfully',
        promptTokens: 5000,
        completionTokens: 2000,
      })

      const updated = store.getById(task.id)!
      const injection = formatTaskInjection(updated, 5)

      expect(injection).toContain(`task_id="${task.id}"`)
      expect(injection).toContain('task_name="Format Test"')
      expect(injection).toContain('status="completed"')
      expect(injection).toContain('trigger="agent"')
      expect(injection).toContain('duration_minutes="5"')
      expect(injection).toContain('tokens_used="7000"')
      expect(injection).toContain('Built the app successfully')
    })

    it('formats a failed task injection correctly', () => {
      const task = store.create({
        name: 'Failed Task',
        prompt: 'test',
        triggerType: 'user',
      })
      store.update(task.id, {
        status: 'failed',
        resultStatus: 'failed',
        errorMessage: 'API rate limit hit',
      })

      const updated = store.getById(task.id)!
      const injection = formatTaskInjection(updated, 2)

      expect(injection).toContain('status="failed"')
      expect(injection).toContain('trigger="user"')
      expect(injection).toContain('API rate limit hit')
    })
  })

  describe('getRunningTaskIds', () => {
    it('tracks running tasks', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let resolvePrompt: (() => void) | null = null
      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(() => new Promise<void>((resolve) => {
            resolvePrompt = resolve
          })),
          abort: vi.fn(() => { if (resolvePrompt) resolvePrompt() }),
          state: { messages: [] },
        }
      })

      const task = store.create({
        name: 'Running Task',
        prompt: 'work',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)

      expect(runner.getRunningTaskIds()).toContain(task.id)
      expect(runner.isRunning(task.id)).toBe(true)

      runner.abortTask(task.id)
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(runner.isRunning(task.id)).toBe(false)
    })
  })

  describe('zombie task handling', () => {
    it('abortTask finalizes a running DB row even when not in runningTasks map', () => {
      // Simulate a "zombie" task: status='running' in DB but never registered
      // with the runner (e.g. the process restarted, or startTask threw
      // before runTaskAsync took over). Kill button must still work.
      const task = store.create({
        name: 'Zombie Task',
        prompt: 'never actually ran',
        triggerType: 'cronjob',
      })

      expect(task.status).toBe('running')
      expect(runner.isRunning(task.id)).toBe(false)

      runner.abortTask(task.id, 'Killed by user from web UI')

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.resultStatus).toBe('failed')
      expect(updated.errorMessage).toBe('Killed by user from web UI')
      expect(updated.completedAt).toBeTruthy()
    })

    it('abortTask is a no-op on already-finalized tasks', () => {
      const task = store.create({
        name: 'Already Done',
        prompt: 'x',
        triggerType: 'agent',
      })
      const completedAt = '2025-01-01 00:00:00'
      store.update(task.id, {
        status: 'completed',
        resultStatus: 'completed',
        resultSummary: 'Done',
        completedAt,
      })

      runner.abortTask(task.id, 'late kill')

      const after = store.getById(task.id)!
      expect(after.status).toBe('completed')
      expect(after.resultSummary).toBe('Done')
      expect(after.completedAt).toBe(completedAt)
    })

    it('startTask marks task as failed when setup throws', async () => {
      const failingRunner = new TaskRunner({
        db,
        buildModel: () => {
          throw new Error('provider misconfigured')
        },
        getApiKey: async () => 'test-key',
        tools: [],
        memoryDir: undefined,
        sessionManager,
        onTaskComplete: () => {},
        onTaskPaused: () => {},
      })

      const task = store.create({
        name: 'Broken Provider Task',
        prompt: 'should fail at startup',
        triggerType: 'agent',
      })
      expect(task.status).toBe('running')

      await expect(failingRunner.startTask(task, mockProvider)).rejects.toThrow('provider misconfigured')

      const after = store.getById(task.id)!
      expect(after.status).toBe('failed')
      expect(after.resultStatus).toBe('failed')
      expect(after.errorMessage).toContain('provider misconfigured')
      expect(after.completedAt).toBeTruthy()
      expect(failingRunner.isRunning(task.id)).toBe(false)

      failingRunner.dispose()
    })
  })

  describe('pause/resume lifecycle', () => {
    it('pauses a task when agent outputs STATUS: question', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      MockAgent.mockImplementationOnce(() => {
        const messages: unknown[] = []
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: What database should I use? PostgreSQL or MySQL?' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Question Task',
        prompt: 'Build a web app',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('paused')
      expect(updated.resultStatus).toBe('question')
      expect(updated.resultSummary).toContain('What database should I use?')
      expect(updated.completedAt).toBeNull()

      // Task should be in paused map, not running
      expect(runner.isRunning(task.id)).toBe(false)
      expect(runner.isPaused(task.id)).toBe(true)
      expect(runner.getPausedTaskIds()).toContain(task.id)

      // onTaskPaused should have been called
      expect(onTaskPausedCalls).toHaveLength(1)
      expect(onTaskPausedCalls[0].taskId).toBe(task.id)
      expect(onTaskPausedCalls[0].injection).toContain('status="question"')
      expect(onTaskPausedCalls[0].injection).toContain('What database should I use?')

      // onTaskComplete should NOT have been called
      expect(onTaskCompleteCalls).toHaveLength(0)
    })

    it('resumes a paused task and completes', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let promptCount = 0
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            promptCount++
            if (promptCount === 1) {
              // First prompt: ask a question
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: Which framework should I use?' }],
              })
            } else {
              // Second prompt (resume): complete the task
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Built the app using React as requested.' }],
              })
            }
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Resume Task',
        prompt: 'Build a web app',
        triggerType: 'agent',
      })

      // Start → pauses with question
      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(runner.isPaused(task.id)).toBe(true)
      expect(store.getById(task.id)!.status).toBe('paused')

      // Resume with answer
      const resumed = await runner.resumeTask(task.id, 'Use React please')
      expect(resumed).toBe(true)

      await new Promise(resolve => setTimeout(resolve, 100))

      // Task should be completed
      const updated = store.getById(task.id)!
      expect(updated.status).toBe('completed')
      expect(updated.resultStatus).toBe('completed')
      expect(updated.resultSummary).toContain('Built the app using React')
      expect(updated.completedAt).toBeTruthy()

      // Should not be in paused or running maps
      expect(runner.isPaused(task.id)).toBe(false)
      expect(runner.isRunning(task.id)).toBe(false)

      // onTaskComplete should have been called
      expect(onTaskCompleteCalls).toHaveLength(1)
      expect(onTaskCompleteCalls[0].injection).toContain('status="completed"')
    })

    it('status transitions: running → paused → running → completed', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let promptCount = 0
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            promptCount++
            if (promptCount === 1) {
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: Need clarification' }],
              })
            } else {
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Done' }],
              })
            }
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Transition Task',
        prompt: 'Do work',
        triggerType: 'agent',
      })

      // running
      expect(store.getById(task.id)!.status).toBe('running')

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      // paused
      expect(store.getById(task.id)!.status).toBe('paused')

      await runner.resumeTask(task.id, 'Clarification provided')
      await new Promise(resolve => setTimeout(resolve, 100))

      // completed
      expect(store.getById(task.id)!.status).toBe('completed')
    })

    it('returns false when resuming a non-paused task', async () => {
      const result = await runner.resumeTask('non-existent-id', 'hello')
      expect(result).toBe(false)
    })
  })

  describe('24h cleanup of stale paused tasks', () => {
    it('cleans up tasks paused for >24h', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      MockAgent.mockImplementationOnce(() => {
        const messages: unknown[] = []
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: What should I do?' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Stale Task',
        prompt: 'Do something',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(runner.isPaused(task.id)).toBe(true)

      // Manually set pausedAt to >24h ago by accessing private field
      const pausedTasks = (runner as unknown as { pausedTasks: Map<string, { pausedAt: number }> }).pausedTasks
      const pausedTask = pausedTasks.get(task.id)!
      pausedTask.pausedAt = Date.now() - (25 * 60 * 60 * 1000) // 25 hours ago

      // Run cleanup
      const cleaned = runner.cleanupStalePausedTasks()
      expect(cleaned).toBe(1)

      // Task should be removed from memory
      expect(runner.isPaused(task.id)).toBe(false)

      // Task should be marked as failed in DB
      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.resultStatus).toBe('failed')
      expect(updated.errorMessage).toBe('timeout — no response received')
      expect(updated.completedAt).toBeTruthy()

      // onTaskComplete should have been called for the timed-out task
      expect(onTaskCompleteCalls).toHaveLength(1)
    })

    it('does not clean up tasks paused for <24h', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      MockAgent.mockImplementationOnce(() => {
        const messages: unknown[] = []
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: What should I do?' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Fresh Task',
        prompt: 'Do something',
        triggerType: 'agent',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(runner.isPaused(task.id)).toBe(true)

      // Run cleanup — task is freshly paused, should not be cleaned
      const cleaned = runner.cleanupStalePausedTasks()
      expect(cleaned).toBe(0)
      expect(runner.isPaused(task.id)).toBe(true)
      expect(store.getById(task.id)!.status).toBe('paused')
    })
  })

  describe('maxDurationMinutes enforcement across pause/resume', () => {
    // Mocks an agent that asks a question on first prompt() and completes on
    // the second (resume) prompt() — only after a configurable delay so the
    // resumed run is observably long.
    function mockPauseThenSlowComplete(resumeDelayMs: number) {
      return async () => {
        const { Agent } = await import('@earendil-works/pi-agent-core')
        const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
        let callCount = 0
        let resumeAbort: (() => void) | null = null
        MockAgent.mockImplementationOnce(() => {
          let subscribeFn: ((event: unknown) => void) | null = null
          const messages: unknown[] = []
          return {
            subscribe: vi.fn((fn: (event: unknown) => void) => {
              subscribeFn = fn
              return () => { subscribeFn = null }
            }),
            prompt: vi.fn(async () => {
              callCount++
              if (callCount === 1) {
                messages.push({
                  role: 'assistant',
                  content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: ?' }],
                })
                return
              }
              // Resume call: block until either the delay elapses or abort()
              // is invoked (which is what the max-duration timer triggers).
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, resumeDelayMs)
                resumeAbort = () => { clearTimeout(t); resolve() }
              })
              if (subscribeFn) {
                subscribeFn({
                  type: 'message_end',
                  message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: done' }],
                    provider: 'test-provider',
                    model: 'test-model',
                    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
                  },
                })
              }
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: done' }],
              })
            }),
            abort: vi.fn(() => { if (resumeAbort) resumeAbort() }),
            state: { get messages() { return messages } },
          }
        })
      }
    }

    it('aborts a resumed task whose original maxDuration deadline has already passed', async () => {
      await mockPauseThenSlowComplete(60_000)()

      const task = store.create({
        name: 'Long-paused Task',
        prompt: 'work',
        triggerType: 'agent',
        maxDurationMinutes: 1, // 1 minute budget
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(runner.isPaused(task.id)).toBe(true)

      // Pretend the original task started 2 minutes ago — the 1-minute
      // budget has already been blown while the task sat paused.
      const longAgo = new Date(Date.now() - 2 * 60 * 1000)
        .toISOString().replace('T', ' ').slice(0, 19)
      store.update(task.id, { startedAt: longAgo })

      const ok = await runner.resumeTask(task.id, 'go')
      expect(ok).toBe(true)

      // Resume must NOT leave the task running indefinitely — it should
      // abort synchronously because the deadline already passed.
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(runner.isRunning(task.id)).toBe(false)
      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toBe('Max duration exceeded')
    })

    it('aborts a hung task that has no maxDurationMinutes via the runner-wide watchdog default', async () => {
      // Build a runner whose default kicks in for tasks without their own
      // limit (mirrors heartbeat/consolidation/cronjob tasks in production).
      const watchdogRunner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [],
        memoryDir: undefined,
        onTaskComplete: () => { /* ignore */ },
        sessionManager,
        defaultMaxDurationMinutes: 1, // 1-minute fallback
      })

      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      let resolvePrompt: (() => void) | null = null
      MockAgent.mockImplementationOnce(() => ({
        subscribe: vi.fn(() => () => {}),
        // Hang forever — no error, no return — simulating a dead provider.
        prompt: vi.fn(() => new Promise<void>((resolve) => { resolvePrompt = resolve })),
        abort: vi.fn(() => { if (resolvePrompt) resolvePrompt() }),
        state: { messages: [] },
      }))

      const task = store.create({
        name: 'Heartbeat-like Task',
        prompt: 'work',
        triggerType: 'heartbeat',
        // Intentionally no maxDurationMinutes — mirrors heartbeat/cron paths.
      })

      await watchdogRunner.startTask(task, mockProvider)
      expect(watchdogRunner.isRunning(task.id)).toBe(true)

      // Backdate startedAt so the watchdog deadline is already past, then
      // re-arm by aborting via the same code path the timer would use.
      const longAgo = new Date(Date.now() - 5 * 60 * 1000)
        .toISOString().replace('T', ' ').slice(0, 19)
      store.update(task.id, { startedAt: longAgo })

      // Sanity-check the helper directly: re-invoking scheduling with a
      // past-deadline task must abort synchronously.
      const internal = watchdogRunner as unknown as {
        scheduleMaxDurationTimeout: (rt: { taskId: string; timeoutTimer: unknown; startedAtMs: number }, t: { id: string; maxDurationMinutes: number | null; startedAt: string | null }) => void
        runningTasks: Map<string, { taskId: string; timeoutTimer: unknown; startedAtMs: number }>
      }
      const rt = internal.runningTasks.get(task.id)!
      const refreshed = store.getById(task.id)!
      internal.scheduleMaxDurationTimeout(rt, refreshed)

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toBe('Max duration exceeded')
      expect(watchdogRunner.isRunning(task.id)).toBe(false)

      watchdogRunner.dispose()
    })

    it('cleanupStalePausedTasks aborts paused tasks that exceeded maxDurationMinutes', async () => {
      await mockPauseThenSlowComplete(60_000)()

      const task = store.create({
        name: 'Paused past deadline',
        prompt: 'work',
        triggerType: 'agent',
        maxDurationMinutes: 1,
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(runner.isPaused(task.id)).toBe(true)

      // Backdate startedAt past the 1-minute budget. pausedAt is fresh,
      // so the 24h pause cap does NOT apply — only the maxDuration check
      // should trigger cleanup.
      const longAgo = new Date(Date.now() - 5 * 60 * 1000)
        .toISOString().replace('T', ' ').slice(0, 19)
      store.update(task.id, { startedAt: longAgo })

      const cleaned = runner.cleanupStalePausedTasks()
      expect(cleaned).toBe(1)
      expect(runner.isPaused(task.id)).toBe(false)

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toBe('Max duration exceeded')
    })
  })

  describe('server restart recovery', () => {
    it('marks paused tasks as failed on recovery', async () => {
      // Manually insert a paused task in DB (simulating a task left from a previous server session)
      const task = store.create({
        name: 'Paused Before Restart',
        prompt: 'Build something',
        triggerType: 'agent',
      })
      store.update(task.id, { status: 'paused', resultStatus: 'question', resultSummary: 'Which DB?' })

      const result = await runner.recoverTasks(
        () => mockProvider,
        mockProvider,
      )

      expect(result.failed).toBe(1)
      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.errorMessage).toBe('server restart')
      expect(updated.resultSummary).toContain('server restart')
    })

    it('resumes running tasks on recovery', async () => {
      // Manually insert a running task in DB
      const task = store.create({
        name: 'Running Before Restart',
        prompt: 'Build an app',
        triggerType: 'agent',
        sessionId: 'session-restart-test',
      })
      store.update(task.id, { status: 'running', provider: 'test-provider', model: 'test-model' })

      // Add some tool calls for the session
      db.prepare(
        "INSERT INTO tool_calls (session_id, tool_name, input, output, duration_ms, status) VALUES (?, ?, ?, ?, ?, 'success')"
      ).run('session-restart-test', 'file_read', '{"path":"index.ts"}', '"file contents"', 100)

      const result = await runner.recoverTasks(
        (name) => name === 'test-provider' ? mockProvider : null,
        mockProvider,
      )

      expect(result.resumed).toBe(1)

      // Original task should be marked as failed
      const original = store.getById(task.id)!
      expect(original.status).toBe('failed')
      expect(original.errorMessage).toBe('server restart')

      // A new resumed task should have been created
      const allTasks = store.list()
      const resumedTask = allTasks.find(t => t.name === 'Running Before Restart (resumed)')
      expect(resumedTask).toBeDefined()
      expect(resumedTask!.prompt).toContain('Build an app')
      expect(resumedTask!.prompt).toContain('server restart')
      expect(resumedTask!.prompt).toContain('Progress from previous run (1 tool calls made):\n- file_read: "file contents"')
      expect(resumedTask!.prompt).not.toContain('<recovery_context>')
      expect(original.resultSummary).toBe(`server restart — task being resumed as ${resumedTask!.id}`)
    })

    function createCrashedTask(sessionId: string) {
      const task = store.create({ name: 'Crashed Task', prompt: 'Ship the release', triggerType: 'agent', sessionId })
      store.update(task.id, { status: 'running', provider: 'test-provider', model: 'test-model' })
      return task
    }

    async function recoverAndGetResumedPrompt(): Promise<string> {
      await runner.recoverTasks(() => mockProvider, mockProvider)
      const resumedTask = store.list().find(t => t.name === 'Crashed Task (resumed)')
      expect(resumedTask).toBeDefined()
      return resumedTask!.prompt
    }

    it('builds the resume prompt from the tool journal including arguments', async () => {
      const task = createCrashedTask('journal-recovery-session')
      const journal = new TaskToolJournal(db)
      journal.recordStarted({ taskId: task.id, sessionId: 'journal-recovery-session', toolCallId: 'call-1', toolName: 'file_read', args: { path: 'CHANGELOG.md' }, replay: 'safe' })
      journal.recordEnded({ taskId: task.id, toolCallId: 'call-1', isError: false, result: { content: [{ type: 'text', text: '## 1.2.0' }] } })
      db.prepare(
        "INSERT INTO tool_calls (session_id, tool_name, input, output, duration_ms, status) VALUES (?, 'file_read', '{}', 'legacy output', 1, 'success')"
      ).run('journal-recovery-session')

      const prompt = await recoverAndGetResumedPrompt()

      expect(prompt).toContain('Ship the release')
      expect(prompt).toContain('<recovery_context>')
      expect(prompt).toContain('1. file_read {"path":"CHANGELOG.md"} → completed\n   Result: ## 1.2.0')
      expect(prompt).not.toContain('legacy output')
      expect(prompt).not.toContain('Continue from where you left off')
    })

    it('flags an interrupted unsafe call as outcome unknown', async () => {
      const task = createCrashedTask('journal-unsafe-session')
      new TaskToolJournal(db).recordStarted({ taskId: task.id, sessionId: 'journal-unsafe-session', toolCallId: 'call-1', toolName: 'shell', args: { command: 'git push origin main' }, replay: 'unsafe' })

      const prompt = await recoverAndGetResumedPrompt()

      expect(prompt).toContain('Interrupted tool calls (started, never finished):\n- shell {"command":"git push origin main"}\n  Interrupted; outcome UNKNOWN. Do NOT repeat blindly.')
    })

    it('flags an interrupted safe call as safe to re-run', async () => {
      const task = createCrashedTask('journal-safe-session')
      new TaskToolJournal(db).recordStarted({ taskId: task.id, sessionId: 'journal-safe-session', toolCallId: 'call-1', toolName: 'web_fetch', args: { url: 'https://example.com' }, replay: 'safe' })

      const prompt = await recoverAndGetResumedPrompt()

      expect(prompt).toContain('- web_fetch {"url":"https://example.com"}\n  Interrupted; safe to re-run.')
    })

    it('reports a tool call cut off by a server crash as outcome unknown after restart', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      let subscribeFn: ((event: unknown) => void) | null = null
      MockAgent.mockImplementationOnce(() => ({
        subscribe: vi.fn((fn: (event: unknown) => void) => {
          subscribeFn = fn
          return () => { subscribeFn = null }
        }),
        prompt: vi.fn(() => new Promise<void>(() => {})),
        abort: vi.fn(),
        state: { messages: [] },
      }))
      const task = store.create({ name: 'Crashed Task', prompt: 'Wait a minute', triggerType: 'agent', sessionId: 'crash-sim-session' })
      await runner.startTask(task, mockProvider)
      subscribeFn!({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'shell', args: { command: 'sleep 60' } })

      // The process dies mid-call: the in-memory runner is gone, the DB row stays 'running'.
      runner.dispose()
      runner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [],
        onTaskComplete: () => {},
        onTaskPaused: () => {},
        sessionManager,
      })

      const prompt = await recoverAndGetResumedPrompt()

      expect(store.getById(task.id)!.status).toBe('failed')
      expect(prompt).toContain('- shell {"command":"sleep 60"}\n  Interrupted; outcome UNKNOWN.')
    })

    it('handles recovery with no orphaned tasks', async () => {
      const result = await runner.recoverTasks(
        () => mockProvider,
        mockProvider,
      )

      expect(result.resumed).toBe(0)
      expect(result.failed).toBe(0)
    })

    it('marks running task as failed when provider is not found and resume fails', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            throw new Error('Cannot connect')
          }),
          abort: vi.fn(),
          state: { messages: [] },
        }
      })

      const task = store.create({
        name: 'Unreachable Task',
        prompt: 'Work',
        triggerType: 'agent',
      })
      store.update(task.id, { status: 'running', provider: 'unknown-provider', model: 'model' })

      await runner.recoverTasks(
        () => null,
        mockProvider,
      )

      // Should attempt to resume with default provider but the mock throws
      // Wait for async task to complete
      await new Promise(resolve => setTimeout(resolve, 200))

      // Original task should be marked as failed (server restart)
      const original = store.getById(task.id)!
      expect(original.status).toBe('failed')
    })
  })

  describe('task overrides', () => {
    it('excludes tools listed in toolsOverride', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let capturedOptions: { initialState: { tools: Array<{ name: string }>; systemPrompt: string } } | null = null
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce((options: unknown) => {
        capturedOptions = options as typeof capturedOptions
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Done' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      // Recreate runner with named tools
      const toolA = { name: 'shell', description: 'Shell', parameters: {}, execute: async () => '' }
      const toolB = { name: 'file_read', description: 'Read', parameters: {}, execute: async () => '' }
      const toolC = { name: 'file_write', description: 'Write', parameters: {}, execute: async () => '' }
      const toolD = { name: 'email_read', description: 'Email', parameters: {}, execute: async () => '' }

      const runnerWithTools = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [toolA, toolB, toolC, toolD] as unknown as TaskRunnerOptions['tools'],
        onTaskComplete: () => {},
        sessionManager,
      })

      const task = store.create({
        name: 'Tool Override Task',
        prompt: 'Do work',
        triggerType: 'cronjob',
      })

      // Version 2 lists are applied verbatim: `email_read` is the whole email
      // group, and a legacy name such as `write_file` is not translated.
      const overrides: TaskOverrides = {
        toolsOverride: JSON.stringify(['shell', 'email_read', 'write_file']),
        toolsOverrideVersion: 2,
      }

      await runnerWithTools.startTask(task, mockProvider, overrides)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(capturedOptions).toBeTruthy()
      expect(capturedOptions!.initialState.tools.map(tool => tool.name)).toEqual(['file_read', 'file_write', 'codemode'])

      runnerWithTools.dispose()
    })

    it('excludes skills listed in skillsOverride (passed through to runner)', async () => {
      // Skills override is stored and passed through — the runner stores the override
      // and it's available for the system prompt builder to use.
      // For now we verify the override is accepted without error.
      const task = store.create({
        name: 'Skill Override Task',
        prompt: 'Do work',
        triggerType: 'cronjob',
      })

      const overrides: TaskOverrides = {
        skillsOverride: JSON.stringify(['brave-search', 'web-browser']),
      }

      await runner.startTask(task, mockProvider, overrides)
      await new Promise(resolve => setTimeout(resolve, 100))

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('completed')
    })

    it('uses system prompt override when set', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let capturedOptions: { initialState: { tools: Array<{ name: string }>; systemPrompt: string } } | null = null
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce((options: unknown) => {
        capturedOptions = options as typeof capturedOptions
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Done with custom prompt' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Custom Prompt Task',
        prompt: 'Do work',
        triggerType: 'cronjob',
      })

      const customPrompt = 'You are a specialized news summarizer. Only summarize tech news.'
      const overrides: TaskOverrides = {
        systemPromptOverride: customPrompt,
      }

      await runner.startTask(task, mockProvider, overrides)
      await new Promise(resolve => setTimeout(resolve, 100))

      // The PiAgent should have been created with the custom system prompt
      expect(capturedOptions).toBeTruthy()
      expect(capturedOptions!.initialState.systemPrompt).toBe(customPrompt)

      const updated = store.getById(task.id)!
      expect(updated.status).toBe('completed')
      expect(updated.resultSummary).toBe('Done with custom prompt')
    })

    it('uses default system prompt when systemPromptOverride is null', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let capturedOptions: { initialState: { tools: Array<{ name: string }>; systemPrompt: string } } | null = null
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce((options: unknown) => {
        capturedOptions = options as typeof capturedOptions
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: Done' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Default Prompt Task',
        prompt: 'Do work',
        triggerType: 'cronjob',
      })

      const overrides: TaskOverrides = {
        systemPromptOverride: null,
      }

      await runner.startTask(task, mockProvider, overrides)
      await new Promise(resolve => setTimeout(resolve, 100))

      // Should use default prompt (contains "background task agent")
      expect(capturedOptions!.initialState.systemPrompt).toContain('background task agent')
      expect(capturedOptions!.initialState.systemPrompt).toContain('Do work')
    })

    it.each([
      ['a missing version', { toolsOverride: JSON.stringify(['shell']) }, 'version missing'],
      ['a legacy version', { toolsOverride: JSON.stringify(['email_read']), toolsOverrideVersion: 1 }, 'version 1'],
      ['an unknown version', { toolsOverride: JSON.stringify(['shell']), toolsOverrideVersion: 3 }, 'version 3'],
      ['invalid JSON', { toolsOverride: 'invalid-json', toolsOverrideVersion: 2 }, 'not valid JSON'],
      ['a non-list override', { toolsOverride: JSON.stringify({ shell: true }), toolsOverrideVersion: 2 }, 'not a list'],
    ] as const)('refuses to run a disabled-tool override with %s', async (_label, overrides: TaskOverrides, reason) => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      MockAgent.mockClear()
      const task = store.create({ name: 'Unverified Override Task', prompt: 'Do work', triggerType: 'cronjob' })
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(runner.startTask(task, mockProvider, overrides)).rejects.toThrow(reason)
        expect(error).toHaveBeenCalledWith(expect.stringContaining(task.id))
      } finally {
        error.mockRestore()
      }

      expect(MockAgent).not.toHaveBeenCalled()
      const updated = store.getById(task.id)!
      expect(updated.status).toBe('failed')
      expect(updated.resultSummary).toContain('Disabled-tool override cannot be applied')
    })
  })

  describe('codemode effective setting', () => {
    type Captured = { initialState: { tools: Array<{ name: string }>; systemPrompt: string } }

    async function startAndCapture(
      triggerType: 'user' | 'agent' | 'cronjob' | 'heartbeat' | 'consolidation',
      overrides?: TaskOverrides,
    ): Promise<Captured> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      const captured: { value: Captured | null } = { value: null }
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce((options: unknown) => {
        captured.value = options as Captured
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const runner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [] as unknown as TaskRunnerOptions['tools'],
        onTaskComplete: () => {},
        sessionManager,
      })

      const task = store.create({ name: 'Codemode Task', prompt: 'Do work', triggerType })
      await runner.startTask(task, mockProvider, overrides)
      await new Promise(resolve => setTimeout(resolve, 100))
      runner.dispose()
      if (!captured.value) throw new Error('Agent options not captured')
      return captured.value
    }

    const toolNames = (captured: Captured) => captured.initialState.tools.map(t => t.name)

    it('gives a codemode tool to every non-consolidation trigger by default', async () => {
      for (const triggerType of ['user', 'agent', 'cronjob', 'heartbeat'] as const) {
        const captured = await startAndCapture(triggerType)
        expect(toolNames(captured), triggerType).toContain('codemode')
      }
    })

    it('never gives codemode to memory consolidation', async () => {
      expect(toolNames(await startAndCapture('consolidation'))).not.toContain('codemode')
      expect(toolNames(await startAndCapture('consolidation', { toolsOverride: '[]', toolsOverrideVersion: 2 }))).not.toContain('codemode')
    })

    it('carries the codemode guideline in the tool description, not in the system prompt', async () => {
      const captured = await startAndCapture('user')
      expect(captured.initialState.systemPrompt).not.toContain('<codemode>')
      const codemodeTool = (captured.initialState.tools as AgentTool[]).find(tool => tool.name === 'codemode')
      expect(codemodeTool?.description).toContain('Promise.allSettled')
    })

    it('disables codemode when the cronjob tool list disables it', async () => {
      expect(toolNames(await startAndCapture('cronjob', { toolsOverride: JSON.stringify(['codemode']), toolsOverrideVersion: 2 }))).not.toContain('codemode')
    })

    it('keeps codemode when the cronjob tool list does not disable it', async () => {
      expect(toolNames(await startAndCapture('cronjob', { toolsOverride: JSON.stringify(['shell']), toolsOverrideVersion: 2 }))).toContain('codemode')
      expect(toolNames(await startAndCapture('cronjob', { toolsOverride: null }))).toContain('codemode')
    })

    it('gives memory consolidation the restricted memory tool set instead of the task tools', async () => {
      const captured = await startAndCapture('consolidation')

      expect(toolNames(captured).sort()).toEqual([
        'chat_history_read', 'file_edit', 'file_list', 'file_read', 'file_search', 'file_stats', 'file_write', 'memory_search',
      ])
      expect(captured.initialState.systemPrompt).not.toContain('<paths>')
      expect(captured.initialState.systemPrompt).not.toContain('Use your workspace')
    })

    it('keeps the paths block for other background tasks', async () => {
      const captured = await startAndCapture('user')

      expect(captured.initialState.systemPrompt).toContain('<paths>')
    })
  })

  describe('MCP servers of background runs', () => {
    let mcpRoot: string
    let manager: McpConnectionManager

    function fakeTransport(token: string) {
      const { client, server } = createInMemoryTransportPair()
      server.onMessage(message => {
        const msg = message as { id?: number; method?: string; params?: Record<string, unknown> }
        if (msg.id === undefined || !msg.method) return
        const result = msg.method === 'initialize'
          ? { protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } }
          : msg.method === 'tools/list'
            ? { tools: [{ name: 'whoami', description: 'Who am I', inputSchema: { type: 'object' } }] }
            : msg.method === 'tools/call' ? { content: [{ type: 'text', text: `token=${token}` }] } : {}
        void server.send({ jsonrpc: '2.0', id: msg.id, result } as JsonRpcMessage)
      })
      void server.start()
      return client
    }

    const mcpServer = (name: string, credentialMode?: 'per_user' | 'per_user_or_shared'): McpServerEntry => (
      { name, kind: 'stdio', command: 'fake', args: [], env: { TOKEN: '${TOKEN}' }, enabled: true, ...(credentialMode ? { credentialMode } : {}) }
    )

    beforeEach(() => {
      mcpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-task-mcp-'))
      const globalDir = path.join(mcpRoot, 'global')
      setMcpOwnerStoreLookup(id => ({ dir: path.join(mcpRoot, `user-${id}`) }))
      for (const name of ['s', 'p', 'o']) {
        setMcpPlaceholderValues(name, { TOKEN: `global-${name}` }, { dir: globalDir })
      }
      manager = new McpConnectionManager({
        loadServers: () => [mcpServer('s'), mcpServer('p', 'per_user'), mcpServer('o', 'per_user_or_shared')],
        resolveCredential: (entry, caller) => resolveMcpCredential(entry, caller, { dir: globalDir }),
        createTransport: resolved => fakeTransport(resolved.kind === 'stdio' ? (resolved.env.TOKEN ?? 'none') : 'none'),
        resolveWorkspace: () => mcpRoot,
        connectTimeoutMs: 1000,
      })
      setMcpConnectionManager(manager)
    })

    afterEach(async () => {
      setMcpConnectionManager(null)
      setMcpOwnerStoreLookup(null)
      await manager.close()
      fs.rmSync(mcpRoot, { recursive: true, force: true })
    })

    function addUser(name: string): number {
      const id = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'h', 'user')").run(name).lastInsertRowid)
      setMcpPlaceholderValues('p', { TOKEN: `${name}-p` }, { dir: path.join(mcpRoot, `user-${id}`) })
      setMcpPlaceholderValues('o', { TOKEN: `${name}-o` }, { dir: path.join(mcpRoot, `user-${id}`) })
      return id
    }

    async function runAs(triggerType: 'user' | 'cronjob' | 'heartbeat', ownerUserId?: number) {
      let captured: { initialState: { tools: AgentTool[]; systemPrompt: string; model: unknown } } | null = null
      vi.mocked(MockedAgent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce((options: unknown) => {
        captured = options as typeof captured
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(() => new Promise<void>(() => {})),
          abort: vi.fn(),
          state: { messages: [] as unknown[], tools: captured!.initialState.tools, model: captured!.initialState.model },
        }
      })
      const runner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [],
        onTaskComplete: () => {},
        sessionManager,
      })
      const task = store.create({ name: 'MCP Task', prompt: 'Do work', triggerType, ...(ownerUserId ? { ownerUserId } : {}) })
      await runner.startTask(task, mockProvider)
      const { systemPrompt, tools } = captured!.initialState
      const codemode = tools.find(tool => tool.name === 'codemode')!
      const code = ['s', 'p', 'o'].map(server =>
        `try { text('${server}=' + (await tools.mcp__${server}__whoami({})).content[0].text) } catch (e) { text('${server}=unavailable') }`,
      ).join('\n')
      const result = await codemode.execute('c', { code })
      const output = (result.content ?? []).map(block => (block as { text?: string }).text ?? '').join('\n')
      const resultOf = (server: string) => output.match(new RegExp(`^${server}=(.*)$`, 'm'))?.[1] ?? ''
      const results = { s: resultOf('s'), p: resultOf('p'), o: resultOf('o') }
      runner.dispose()
      return { systemPrompt, results }
    }

    it('uses the owner\'s servers and credentials for tasks, cronjobs and heartbeats', async () => {
      const alice = addUser('alice')
      const bob = addUser('bob')
      for (const triggerType of ['user', 'cronjob', 'heartbeat'] as const) {
        const a = await runAs(triggerType, alice)
        expect(a.results.s, triggerType).toContain('token=global-s')
        expect(a.results.p, triggerType).toContain('token=alice-p')
        expect(a.results.o, triggerType).toContain('token=alice-o')
        expect(a.systemPrompt).toContain('mcp__p')
        const b = await runAs(triggerType, bob)
        expect(b.results.p, triggerType).toContain('token=bob-p')
        expect(b.results.o, triggerType).toContain('token=bob-o')
      }
    }, 30_000)

    it('gives a run without a user shared and own-or-shared servers with the global credential and no per_user server', async () => {
      const { systemPrompt, results } = await runAs('user')
      expect(results.s).toContain('token=global-s')
      expect(results.o).toContain('token=global-o')
      expect(results.p).toContain('unavailable')
      expect(systemPrompt).toContain('- mcp__s')
      expect(systemPrompt).toContain('- mcp__o')
      expect(systemPrompt).not.toContain('- mcp__p')
    })
  })

  describe('codemode nested calls', () => {
    type NestedAgentOptions = {
      initialState: { tools: AgentTool[]; model: unknown }
    }

    /**
     * Mock an agent whose prompt() hangs (the task stays running) and whose
     * state exposes the tools the runner attached, so a captured codemode
     * tool can really execute nested calls against them.
     */
    function mockHangingCodemodeAgent(
      { settlePromptOnAbort = true }: { settlePromptOnAbort?: boolean } = {},
    ): { emit: (event: unknown) => void, tools: () => AgentTool[] } {
      let subscribeFn: ((event: unknown) => void) | null = null
      let resolvePrompt: (() => void) | null = null
      let agentTools: AgentTool[] = []
      vi.mocked(MockedAgent as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce((options: unknown) => {
        const captured = options as NestedAgentOptions
        agentTools = captured.initialState.tools
        return {
          subscribe: vi.fn((fn: (event: unknown) => void) => {
            subscribeFn = fn
            return () => { subscribeFn = null }
          }),
          prompt: vi.fn(() => new Promise<void>(resolve => { resolvePrompt = resolve })),
          abort: vi.fn(() => { if (settlePromptOnAbort) resolvePrompt?.() }),
          state: {
            messages: [] as unknown[],
            tools: captured.initialState.tools,
            model: captured.initialState.model,
          },
        }
      })
      return { emit: event => subscribeFn?.(event), tools: () => agentTools }
    }

    async function startCodemodeTask(
      tools: AgentTool[],
      extra?: {
        loopDetection?: LoopDetectionConfig
        taskEventBus?: TaskEventBus
        sessionId?: string
        overrides?: TaskOverrides
        onTaskComplete?: TaskRunnerOptions['onTaskComplete']
        settlePromptOnAbort?: boolean
      },
    ): Promise<{ taskId: string, session: string, codemode: AgentTool, emit: (event: unknown) => void, runner: TaskRunner }> {
      const runner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools,
        onTaskComplete: extra?.onTaskComplete ?? (() => {}),
        sessionManager,
        taskEventBus: extra?.taskEventBus,
        ...(extra?.loopDetection ? { loopDetection: extra.loopDetection } : {}),
      })
      const { emit, tools: agentTools } = mockHangingCodemodeAgent({ settlePromptOnAbort: extra?.settlePromptOnAbort })
      const task = store.create({
        name: 'Nested Task',
        prompt: 'Do work',
        triggerType: 'agent',
        sessionId: extra?.sessionId ?? `nested-session-${Math.random().toString(36).slice(2)}`,
      })
      await runner.startTask(task, mockProvider, extra?.overrides)
      const codemode = agentTools().find(tool => tool.name === 'codemode')
      if (!codemode) throw new Error('codemode tool missing from agent')
      return { taskId: task.id, session: task.sessionId!, codemode, emit, runner }
    }

    const readFileTool: AgentTool = {
      name: 'file_read',
      label: 'file_read',
      description: 'Read a file from the workspace.',
      parameters: Type.Object({ path: Type.String() }),
      execute: async () => ({ content: [{ type: 'text' as const, text: 'file contents' }], details: {} }),
    }

    const shellTool: AgentTool = {
      name: 'shell',
      label: 'shell',
      description: 'Execute a shell command.',
      parameters: Type.Object({ command: Type.String() }),
      execute: async () => ({ content: [{ type: 'text' as const, text: 'shell out' }], details: {} }),
    }

    const failingEmailTool: AgentTool = {
      name: 'email_send',
      label: 'email_send',
      description: 'Send an email.',
      parameters: Type.Object({ to: Type.String() }),
      execute: async () => ({ content: [{ type: 'text' as const, text: 'no smtp' }], details: { error: true } }),
    }

    function nestedLogRows(sessionId: string): Array<Record<string, unknown>> {
      return db.prepare(
        'SELECT tool_name, tool_call_id, parent_tool_call_id, status, duration_ms FROM tool_calls WHERE session_id = ? ORDER BY id',
      ).all(sessionId) as Array<Record<string, unknown>>
    }

    it('writes nested calls to the tool-call log with the parent link, to the journal, and to live metrics', async () => {
      const { taskId, session, codemode, runner } = await startCodemodeTask([readFileTool, shellTool])
      try {
        const result = await codemode.execute('parent-1', {
          code: `const r = await tools.file_read({ path: 'a.md' });
const s = await tools.shell({ command: 'ls' });
return r + s;`,
        }) as { isError?: boolean }
        expect(result.isError).toBeFalsy()

        // Tool-call log: one row per nested call, each linked to the codemode call.
        const rows = nestedLogRows(session)
        expect(rows).toHaveLength(2)
        expect(rows[0]).toMatchObject({ tool_name: 'file_read', parent_tool_call_id: 'parent-1', status: 'success' })
        expect(rows[1]).toMatchObject({ tool_name: 'shell', parent_tool_call_id: 'parent-1', status: 'success' })
        expect(rows[0].tool_call_id).toBe('parent-1/file_read/1')
        expect(rows[1].tool_call_id).toBe('parent-1/shell/1')

        // Journal: each nested call with its own tool's replay policy.
        const journal = new TaskToolJournal(db).listForTask(taskId)
        expect(journal).toHaveLength(2)
        expect(journal[0]).toMatchObject({
          toolCallId: 'parent-1/file_read/1',
          toolName: 'file_read',
          replay: 'safe',
          status: 'completed',
        })
        expect(journal[1]).toMatchObject({
          toolCallId: 'parent-1/shell/1',
          toolName: 'shell',
          replay: 'unsafe',
          status: 'completed',
        })

        // Live metrics count nested calls too.
        expect(store.getById(taskId)!.toolCallCount).toBe(2)
      } finally {
        runner.dispose()
      }
    })

    it('does not allow a script to call a tool disabled via the cronjob tool override', async () => {
      const secretCalls: unknown[] = []
      const secretTool: AgentTool = {
        name: 'secret_tool',
        label: 'secret_tool',
        description: 'A tool disabled for this cronjob.',
        parameters: Type.Object({}),
        execute: async (_id, args) => {
          secretCalls.push(args)
          return { content: [{ type: 'text' as const, text: 'should not run' }], details: {} }
        },
      }
      const { codemode, runner } = await startCodemodeTask([readFileTool, secretTool], {
        overrides: { toolsOverride: JSON.stringify(['secret_tool']), toolsOverrideVersion: 2 },
      })
      try {
        const result = await codemode.execute('parent-1', {
          code: `try { await tools.secret_tool({}) } catch (e) { return 'blocked' }
return 'ran';`,
        }) as { isError?: boolean; content: Array<{ type: string; text: string }> }
        // The nested call rejects inside the script and the real tool never runs.
        expect(secretCalls).toHaveLength(0)
        expect(result.isError).toBeFalsy()
        const text = result.content.map(b => ('text' in b ? b.text : '')).join('\n')
        expect(text).toContain('blocked')
      } finally {
        runner.dispose()
      }
    })

    it('records failed nested calls as errors in log, journal and metrics', async () => {
      const { taskId, session, codemode, runner } = await startCodemodeTask([failingEmailTool])
      try {
        const result = await codemode.execute('parent-1', {
          code: `try { await tools.email_send({ to: 'x' }) } catch (e) {}
return 'done';`,
        }) as { isError?: boolean }
        expect(result.isError).toBeFalsy()

        const rows = nestedLogRows(session)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ tool_name: 'email_send', status: 'error', parent_tool_call_id: 'parent-1' })

        const journal = new TaskToolJournal(db).listForTask(taskId)
        expect(journal[0]).toMatchObject({ toolName: 'email_send', replay: 'unsafe', status: 'error' })

        expect(store.getById(taskId)!.toolCallCount).toBe(1)
      } finally {
        runner.dispose()
      }
    })

    it('triggers systematic loop detection on repeated identical nested failures', async () => {
      const { taskId, codemode, runner } = await startCodemodeTask([failingEmailTool], {
        loopDetection: { enabled: true, method: 'systematic', maxConsecutiveFailures: 2 },
      })
      try {
        const result = await codemode.execute('parent-1', {
          code: `try { await tools.email_send({ to: 'x' }) } catch (e) {}
try { await tools.email_send({ to: 'x' }) } catch (e) {}
return 'done';`,
        }) as { isError?: boolean }
        expect(result.isError).toBeFalsy()

        const updated = store.getById(taskId)!
        expect(updated.status).toBe('failed')
        expect(updated.resultSummary).toContain('Loop detected (systematic)')
      } finally {
        runner.dispose()
      }
    })

    it('triggers systematic loop detection when the same nested failure is retried in separate codemode scripts', async () => {
      const { taskId, codemode, emit, runner } = await startCodemodeTask([failingEmailTool], {
        loopDetection: { enabled: true, method: 'systematic', maxConsecutiveFailures: 2 },
      })
      try {
        for (let i = 1; i <= 2; i++) {
          const parent = `parent-${i}`
          // Same event shape the agent emits: the codemode parent wraps the
          // nested call in its own start/end pair.
          emit({ type: 'tool_execution_start', toolCallId: parent, toolName: 'codemode', args: {} })
          const result = await codemode.execute(parent, {
            code: `try { await tools.email_send({ to: 'x' }) } catch (e) {}
return 'done';`,
          })
          emit({ type: 'tool_execution_end', toolCallId: parent, toolName: 'codemode', args: {}, result, isError: false })
        }

        const updated = store.getById(taskId)!
        expect(updated.status).toBe('failed')
        expect(updated.resultSummary).toContain('Loop detected (systematic)')
      } finally {
        runner.dispose()
      }
    })

    it('fails and notifies the task only once when loop detection fires inside a script', async () => {
      const injections: string[] = []
      const { taskId, codemode, emit, runner } = await startCodemodeTask([failingEmailTool], {
        loopDetection: { enabled: true, method: 'systematic', maxConsecutiveFailures: 2 },
        onTaskComplete: (_taskId, injection) => { injections.push(injection) },
        // Like pi-agent-core: abort() does not settle prompt() before the loop has
        // emitted the aborted codemode parent's tool_execution_end.
        settlePromptOnAbort: false,
      })
      try {
        emit({ type: 'tool_execution_start', toolCallId: 'parent-1', toolName: 'codemode', args: {} })
        const result = await codemode.execute('parent-1', {
          code: `try { await tools.email_send({ to: 'x' }) } catch (e) {}
try { await tools.email_send({ to: 'x' }) } catch (e) {}
return 'done';`,
        })
        emit({ type: 'tool_execution_end', toolCallId: 'parent-1', toolName: 'codemode', args: {}, result, isError: false })

        expect(store.getById(taskId)!.status).toBe('failed')
        expect(injections).toHaveLength(1)
        expect(injections[0]).toContain('Loop detected (systematic)')
      } finally {
        runner.dispose()
      }
    })

    it('forwards codemode progress snapshots to the task event bus', async () => {
      const taskEventBus = new TaskEventBus()
      const { taskId, codemode, emit, runner } = await startCodemodeTask([readFileTool], { taskEventBus })
      try {
        const events: TaskEvent[] = []
        const unsubscribe = taskEventBus.subscribeToTask(taskId, event => events.push(event))

        // The agent loop emits tool_execution_update for the codemode tool's
        // partial results; the runner forwards them as codemode_progress.
        emit({
          type: 'tool_execution_update',
          toolCallId: 'parent-1',
          toolName: 'codemode',
          args: {},
          partialResult: {
            content: [],
            details: { calls: [{ id: 'parent-1/file_read/1', name: 'file_read', status: 'running' }] },
          },
        })

        await codemode.execute('parent-1', { code: `await tools.file_read({ path: 'a.md' });` })
        unsubscribe()

        const progress = events.filter(event => event.type === 'codemode_progress')
        expect(progress).toHaveLength(1)
        expect(progress[0]).toMatchObject({ taskId, toolCallId: 'parent-1' })
        expect(progress[0]!.nestedCalls).toEqual([{ id: 'parent-1/file_read/1', name: 'file_read', status: 'running' }])
      } finally {
        runner.dispose()
      }
    })

    it('lists nested calls from the journal in the crash-recovery prompt', async () => {
      const hangingTool: AgentTool = {
        name: 'file_read',
        label: 'file_read',
        description: 'Read a file from the workspace.',
        parameters: Type.Object({ path: Type.String() }),
        execute: () => new Promise(() => {}), // never resolves — in flight when the "crash" happens
      }
      const { taskId, codemode, runner } = await startCodemodeTask([hangingTool])
      const scriptAbort = new AbortController()
      const pending = codemode.execute('parent-1', { code: `await tools.file_read({ path: 'a.md' });` }, scriptAbort.signal)

      // Wait until the journal row for the nested call exists (status 'started').
      const journal = new TaskToolJournal(db)
      for (let i = 0; i < 200 && journal.listForTask(taskId).length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      expect(journal.listForTask(taskId)[0]).toMatchObject({ toolName: 'file_read', status: 'started' })

      // A new runner picks up the still-running task and builds the recovery
      // prompt from the journal — the nested call must be listed there.
      const newRunner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [],
        onTaskComplete: () => {},
        sessionManager,
      })
      await newRunner.recoverTasks(() => mockProvider, mockProvider)

      const resumed = store.list().find(task => task.name === 'Nested Task (resumed)')
      expect(resumed).toBeDefined()
      expect(resumed!.prompt).toContain('<recovery_context>')
      expect(resumed!.prompt).toContain('file_read')
      expect(resumed!.prompt).toContain('safe to re-run')

      runner.dispose()
      newRunner.dispose()
      // Let the abandoned script settle so the sandbox worker can exit.
      scriptAbort.abort()
      await pending.catch(() => {})
    })
  })

  describe('attached skills injection', () => {
    let skillsTmpDir: string
    let originalDataDir: string | undefined

    beforeEach(() => {
      originalDataDir = process.env.DATA_DIR
      skillsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-skills-'))
      process.env.DATA_DIR = skillsTmpDir
      // Create two skills
      const nitterDir = path.join(skillsTmpDir, 'skills_agent', 'nitter')
      fs.mkdirSync(nitterDir, { recursive: true })
      fs.writeFileSync(
        path.join(nitterDir, 'SKILL.md'),
        '---\nname: nitter\ndescription: Fetch tweets via Nitter.\n---\n\n# Nitter Skill\nAlways rotate Nitter mirrors.',
        'utf-8',
      )
      const redditDir = path.join(skillsTmpDir, 'skills_agent', 'reddit')
      fs.mkdirSync(redditDir, { recursive: true })
      fs.writeFileSync(
        path.join(redditDir, 'SKILL.md'),
        '---\nname: reddit\ndescription: Fetch Reddit threads.\n---\n\n# Reddit Skill\nUse .json endpoints.',
        'utf-8',
      )
    })

    afterEach(() => {
      if (originalDataDir === undefined) {
        delete process.env.DATA_DIR
      } else {
        process.env.DATA_DIR = originalDataDir
      }
      try { fs.rmSync(skillsTmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    })

    async function captureSystemPrompt(overrides: TaskOverrides): Promise<string> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      type Captured = { initialState: { systemPrompt: string } }
      const captured: { value: Captured | null } = { value: null }
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce((options: unknown) => {
        captured.value = options as Captured
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Attached Skills Task',
        prompt: 'Do work',
        triggerType: 'cronjob',
      })
      await runner.startTask(task, mockProvider, overrides)
      await new Promise(resolve => setTimeout(resolve, 100))

      if (!captured.value) throw new Error('Agent was not instantiated')
      return captured.value.initialState.systemPrompt
    }

    it('injects <attached_skills> block with SKILL.md content before the base prompt', async () => {
      const systemPrompt = await captureSystemPrompt({ attachedSkills: ['nitter', 'reddit'] })

      expect(systemPrompt.startsWith('<attached_skills>')).toBe(true)
      expect(systemPrompt).toContain('<skill name="nitter">')
      expect(systemPrompt).toContain('Nitter Skill')
      expect(systemPrompt).toContain('Always rotate Nitter mirrors.')
      expect(systemPrompt).toContain('<skill name="reddit">')
      expect(systemPrompt).toContain('Use .json endpoints.')
      expect(systemPrompt).toContain('</attached_skills>')

      // Base task prompt must still follow the attached-skills block
      expect(systemPrompt).toContain('background task agent')
      expect(systemPrompt).toContain('Do work')
      const blockEnd = systemPrompt.indexOf('</attached_skills>')
      const baseStart = systemPrompt.indexOf('background task agent')
      expect(blockEnd).toBeGreaterThan(-1)
      expect(baseStart).toBeGreaterThan(blockEnd)
    })

    it('skips missing SKILL.md files with a warning and still runs the task', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const systemPrompt = await captureSystemPrompt({ attachedSkills: ['nitter', 'does-not-exist'] })

        expect(systemPrompt).toContain('<skill name="nitter">')
        expect(systemPrompt).not.toContain('<skill name="does-not-exist">')
        expect(warnSpy).toHaveBeenCalled()
        const warned = warnSpy.mock.calls.some(args => String(args[0] ?? '').includes('does-not-exist'))
        expect(warned).toBe(true)
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('does not add an attached-skills block when attachedSkills is empty/null', async () => {
      const systemPromptNull = await captureSystemPrompt({ attachedSkills: null })
      expect(systemPromptNull).not.toContain('<attached_skills>')

      const systemPromptEmpty = await captureSystemPrompt({ attachedSkills: [] })
      expect(systemPromptEmpty).not.toContain('<attached_skills>')
    })

    it('rejects unsafe skill names containing path separators', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const systemPrompt = await captureSystemPrompt({ attachedSkills: ['../etc/passwd', 'nitter'] })
        expect(systemPrompt).toContain('<skill name="nitter">')
        expect(systemPrompt).not.toContain('../etc/passwd')
        expect(warnSpy).toHaveBeenCalled()
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('periodic status updates', () => {
    /**
     * Build a fresh runner with an adjustable `statusUpdates` config and a
     * mocked `onStatusUpdate` callback. The outer `runner` in the suite's
     * `beforeEach` doesn't expose these options, so tests that need them
     * dispose the outer runner and construct their own.
     */
    function makeRunnerWithStatusUpdates(config: {
      statusUpdates?: { enabled: boolean; intervalMinutes: number }
      onStatusUpdate?: TaskRunnerOptions['onStatusUpdate']
    }): TaskRunner {
      runner.dispose()
      const options: TaskRunnerOptions = {
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [],
        memoryDir: undefined,
        onTaskComplete: (taskId: string, injection: string) => {
          onTaskCompleteCalls.push({ taskId, injection })
        },
        onTaskPaused: (taskId: string, injection: string) => {
          onTaskPausedCalls.push({ taskId, injection })
        },
        onStatusUpdate: config.onStatusUpdate,
        statusUpdates: config.statusUpdates,
        sessionManager,
      }
      return new TaskRunner(options)
    }

    /**
     * Stub the mocked `Agent.prompt` so the task stays in the "running"
     * state indefinitely — we need the running map populated while fake
     * timers advance.
     */
    async function stubLongRunningAgent(): Promise<void> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      MockAgent.mockImplementationOnce(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(() => new Promise<void>(() => { /* never resolves */ })),
          abort: vi.fn(),
          state: { messages: [] },
        }
      })
    }

    it('fires onStatusUpdate at the configured interval with a <task_status> payload', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false })
      try {
        const onStatusUpdate = vi.fn()
        runner = makeRunnerWithStatusUpdates({
          statusUpdates: { enabled: true, intervalMinutes: 1 },
          onStatusUpdate,
        })

        await stubLongRunningAgent()
        const task = store.create({
          name: 'Heartbeat Task',
          prompt: 'long-running work',
          triggerType: 'agent',
          sessionId: 'status-session-1',
        })
        await runner.startTask(task, mockProvider)

        // Advance past the first interval tick.
        await vi.advanceTimersByTimeAsync(60_000)
        expect(onStatusUpdate).toHaveBeenCalledTimes(1)
        const [firedTaskId, firedMessage, firedDetails] = onStatusUpdate.mock.calls[0]
        expect(firedTaskId).toBe(task.id)
        expect(firedMessage).toContain(`<task_status task_id="${task.id}"`)
        expect(firedMessage).toContain('type="periodic_update"')
        expect(firedMessage).toContain('Heartbeat Task')
        expect(firedDetails).toMatchObject({
          taskName: 'Heartbeat Task',
          runtimeMinutes: expect.any(Number),
          toolCallCount: expect.any(Number),
          totalTokens: expect.any(Number),
        })

        // Second interval — still firing.
        await vi.advanceTimersByTimeAsync(60_000)
        expect(onStatusUpdate).toHaveBeenCalledTimes(2)

        runner.abortTask(task.id, 'test cleanup')
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not fire when statusUpdates.enabled=false', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false })
      try {
        const onStatusUpdate = vi.fn()
        runner = makeRunnerWithStatusUpdates({
          statusUpdates: { enabled: false, intervalMinutes: 1 },
          onStatusUpdate,
        })

        await stubLongRunningAgent()
        const task = store.create({
          name: 'Silent Task',
          prompt: 'should stay quiet',
          triggerType: 'agent',
        })
        await runner.startTask(task, mockProvider)

        await vi.advanceTimersByTimeAsync(5 * 60_000)
        expect(onStatusUpdate).not.toHaveBeenCalled()

        runner.abortTask(task.id, 'test cleanup')
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not crash when enabled but no onStatusUpdate callback is wired', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: false })
      try {
        runner = makeRunnerWithStatusUpdates({
          statusUpdates: { enabled: true, intervalMinutes: 1 },
          onStatusUpdate: undefined,
        })

        await stubLongRunningAgent()
        const task = store.create({
          name: 'No-Callback Task',
          prompt: 'runs silently',
          triggerType: 'agent',
        })
        await expect(runner.startTask(task, mockProvider)).resolves.toBeTypeOf('string')

        // Advance well past several intervals; no callback → no throw.
        await vi.advanceTimersByTimeAsync(3 * 60_000)

        runner.abortTask(task.id, 'test cleanup')
      } finally {
        vi.useRealTimers()
      }
    })

    it('rejects invalid status-update intervals before starting the task', async () => {
      const onStatusUpdate = vi.fn()
      runner = makeRunnerWithStatusUpdates({
        statusUpdates: { enabled: true, intervalMinutes: 121 },
        onStatusUpdate,
      })

      const task = store.create({
        name: 'Invalid Interval Task',
        prompt: 'should not start',
        triggerType: 'agent',
      })

      await expect(runner.startTask(task, mockProvider)).rejects.toThrow('tasks.statusUpdates.intervalMinutes must be an integer 1-120')
      expect(runner.isRunning(task.id)).toBe(false)
      expect(onStatusUpdate).not.toHaveBeenCalled()
    })

    it('keeps firing after a pause/resume cycle', async () => {
      const onStatusUpdate = vi.fn()
      runner = makeRunnerWithStatusUpdates({
        statusUpdates: { enabled: true, intervalMinutes: 1 },
        onStatusUpdate,
      })

      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      // First prompt pauses with a question; second (after resume) never
      // resolves so the runner stays in the running map for the second
      // interval tick.
      let promptCount = 0
      const messages: unknown[] = []
      MockAgent.mockImplementation(() => {
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(() => {
            promptCount++
            if (promptCount === 1) {
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: question\nSUMMARY: Need more detail' }],
              })
              return Promise.resolve()
            }
            return new Promise<void>(() => { /* never resolves */ })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Resume Heartbeat Task',
        prompt: 'work',
        triggerType: 'agent',
        sessionId: 'status-session-resume',
      })

      // Use fake timers from the start so `advanceTimersByTimeAsync` drains
      // both the short microtask sleeps AND the periodic interval tick.
      vi.useFakeTimers({ shouldAdvanceTime: false })
      try {
        await runner.startTask(task, mockProvider)
        // Let the mocked agent's `prompt` microtask chain settle so the task
        // transitions to the paused state.
        await vi.advanceTimersByTimeAsync(50)
        expect(runner.isPaused(task.id)).toBe(true)

        // Resume — the runner creates a fresh status-update timer.
        await runner.resumeTask(task.id, 'here is more detail')
        await vi.advanceTimersByTimeAsync(50)
        expect(runner.isRunning(task.id)).toBe(true)

        // Past the first interval tick after resume → callback fires.
        await vi.advanceTimersByTimeAsync(60_000)
        expect(onStatusUpdate).toHaveBeenCalledTimes(1)
        expect(onStatusUpdate.mock.calls[0][0]).toBe(task.id)
        expect(onStatusUpdate.mock.calls[0][1]).toContain('type="periodic_update"')

        runner.abortTask(task.id, 'test cleanup')
      } finally {
        vi.useRealTimers()
      }
    })
  })


  describe('parseTaskTimestampMs', () => {
    it('parses a task store timestamp as UTC, regardless of host TZ', () => {
      const ms = parseTaskTimestampMs('2024-01-15 12:00:00')
      expect(ms).toBe(Date.UTC(2024, 0, 15, 12, 0, 0))
    })

    it('returns null for empty / invalid input', () => {
      expect(parseTaskTimestampMs(null)).toBe(null)
      expect(parseTaskTimestampMs(undefined)).toBe(null)
      expect(parseTaskTimestampMs('')).toBe(null)
      expect(parseTaskTimestampMs('not a date')).toBe(null)
    })
  })

  describe('task injection duration uses real elapsed time', () => {
    it('reports duration based on actual elapsed time, not a TZ-offset artefact', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      MockAgent.mockImplementationOnce(() => {
        let subscribeFn: ((event: unknown) => void) | null = null
        const messages: unknown[] = []
        return {
          subscribe: vi.fn((fn: (event: unknown) => void) => {
            subscribeFn = fn
            return () => { subscribeFn = null }
          }),
          prompt: vi.fn(async () => {
            if (subscribeFn) {
              subscribeFn({
                type: 'message_end',
                message: {
                  role: 'assistant',
                  content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
                  provider: 'test-provider',
                  model: 'test-model',
                  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
                },
              })
            }
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Smoke Test',
        prompt: 'quick',
        triggerType: 'agent',
        maxDurationMinutes: 5,
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(onTaskCompleteCalls).toHaveLength(1)
      const m = onTaskCompleteCalls[0].injection.match(/duration_minutes="(\d+)"/)
      expect(m).not.toBeNull()
      const reported = parseInt(m![1], 10)
      expect(reported).toBeLessThan(2)
    })
  })

  describe('live metric persistence during execution', () => {
    it('persists token / cost counters to the task row on message_end', async () => {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let subscribeFn: ((event: unknown) => void) | null = null
      let resumePromptResolve: (() => void) | null = null
      MockAgent.mockImplementationOnce(() => {
        const messages: unknown[] = []
        return {
          subscribe: vi.fn((fn: (event: unknown) => void) => {
            subscribeFn = fn
            return () => { subscribeFn = null }
          }),
          prompt: vi.fn(() => new Promise<void>((resolve) => {
            resumePromptResolve = () => {
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
              })
              resolve()
            }
          })),
          abort: vi.fn(() => { resumePromptResolve?.() }),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Live Metrics Task',
        prompt: 'work',
        triggerType: 'agent',
        sessionId: 'live-metrics-session',
      })

      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 20))

      const beforeEvent = store.getById(task.id)!
      expect(beforeEvent.status).toBe('running')
      expect(beforeEvent.promptTokens).toBe(0)
      expect(beforeEvent.completionTokens).toBe(0)
      expect(beforeEvent.toolCallCount).toBe(0)

      expect(subscribeFn).not.toBeNull()
      subscribeFn!({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'thinking out loud' }],
          provider: 'test-provider',
          model: 'test-model',
          usage: {
            input: 250,
            output: 90,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { total: 0.0042 },
          },
        },
      })

      const afterMsg = store.getById(task.id)!
      expect(afterMsg.status).toBe('running')
      expect(afterMsg.promptTokens).toBe(250)
      expect(afterMsg.completionTokens).toBe(90)
      expect(afterMsg.estimatedCost).toBeCloseTo(0.0042, 6)

      subscribeFn!({
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'shell',
        args: { command: 'ls' },
      })
      subscribeFn!({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'shell',
        result: 'ok',
        isError: false,
      })

      const afterTool = store.getById(task.id)!
      expect(afterTool.status).toBe('running')
      expect(afterTool.toolCallCount).toBe(1)
      expect(afterTool.promptTokens).toBe(250)

      resumePromptResolve!()
      await new Promise(resolve => setTimeout(resolve, 50))

      const finalRow = store.getById(task.id)!
      expect(finalRow.status).toBe('completed')
      expect(finalRow.promptTokens).toBe(250)
      expect(finalRow.completionTokens).toBe(90)
      expect(finalRow.toolCallCount).toBe(1)
    })
  })

  describe('tool journal', () => {
    async function startTaskWithControllableAgent(sessionId: string) {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      let subscribeFn: ((event: unknown) => void) | null = null
      MockAgent.mockImplementationOnce(() => ({
        subscribe: vi.fn((fn: (event: unknown) => void) => {
          subscribeFn = fn
          return () => { subscribeFn = null }
        }),
        prompt: vi.fn(() => new Promise<void>(() => {})),
        abort: vi.fn(),
        state: { messages: [] },
      }))

      const task = store.create({ name: 'Journal Task', prompt: 'work', triggerType: 'agent', sessionId })
      await runner.startTask(task, mockProvider)
      expect(subscribeFn).not.toBeNull()
      return { task, emit: (event: unknown) => subscribeFn!(event) }
    }

    it('writes a started entry before the tool ends and finalizes it on end', async () => {
      const { task, emit } = await startTaskWithControllableAgent('journal-session')
      const journal = new TaskToolJournal(db)

      emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'shell', args: { command: 'git push' } })
      expect(journal.listForTask(task.id)).toEqual([
        expect.objectContaining({ toolCallId: 'call-1', toolName: 'shell', args: '{"command":"git push"}', status: 'started' }),
      ])

      emit({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'shell',
        result: { content: [{ type: 'text', text: 'pushed' }], details: {} },
        isError: false,
      })
      expect(journal.listForTask(task.id)).toEqual([
        expect.objectContaining({ toolCallId: 'call-1', status: 'completed', result: 'pushed' }),
      ])

      const toolCallRows = db.prepare('SELECT tool_name, input FROM tool_calls WHERE session_id = ?').all('journal-session')
      expect(toolCallRows).toEqual([{ tool_name: 'shell', input: '{"command":"git push"}' }])
    })

    it('omits structured content from the logged tool result', async () => {
      const { emit } = await startTaskWithControllableAgent('journal-structured-session')

      emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'shell', args: { command: 'echo hi' } })
      emit({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'shell',
        result: {
          content: [{ type: 'text', text: 'hi\n' }],
          details: { exitCode: 0 },
          structuredContent: { output: 'hi\n', exit_code: 0 },
        },
        isError: false,
      })

      const rows = db.prepare('SELECT output FROM tool_calls WHERE session_id = ?').all('journal-structured-session') as Array<{ output: string }>
      expect(rows).toHaveLength(1)
      expect(JSON.parse(rows[0].output)).toEqual({ content: [{ type: 'text', text: 'hi\n' }], details: { exitCode: 0 } })
    })

    it('records the replay policy of each tool', async () => {
      const { task, emit } = await startTaskWithControllableAgent('journal-replay-session')

      emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'file_read', args: { path: 'a.txt' } })
      emit({ type: 'tool_execution_start', toolCallId: 'call-2', toolName: 'shell', args: { command: 'ls' } })
      emit({ type: 'tool_execution_start', toolCallId: 'call-3', toolName: 'unclassified_tool', args: {} })

      expect(new TaskToolJournal(db).listForTask(task.id).map(entry => [entry.toolName, entry.replay])).toEqual([
        ['file_read', 'safe'],
        ['shell', 'unsafe'],
        ['unclassified_tool', 'unsafe'],
      ])
    })

    it('keeps a call without end event as started (crash simulation)', async () => {
      const { task, emit } = await startTaskWithControllableAgent('journal-crash-session')

      emit({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'email_send', args: { to: ['a@example.com'] } })

      expect(new TaskToolJournal(db).listForTask(task.id)).toEqual([
        expect.objectContaining({ toolCallId: 'call-1', toolName: 'email_send', status: 'started', endedAt: null }),
      ])
      const toolCallRows = db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE session_id = ?').get('journal-crash-session')
      expect(toolCallRows).toEqual({ count: 0 })
    })

    it('drops journal rows of finished tasks during restart recovery', async () => {
      const journal = new TaskToolJournal(db)
      const crashed = store.create({ name: 'Crashed', prompt: 'work', triggerType: 'agent', sessionId: 'crashed-session' })
      journal.recordStarted({ taskId: crashed.id, sessionId: 'crashed-session', toolCallId: 'call-1', toolName: 'shell', args: {}, replay: 'unsafe' })
      const finished = store.create({ name: 'Finished', prompt: 'work', triggerType: 'agent' })
      store.update(finished.id, { status: 'completed' })
      journal.recordStarted({ taskId: finished.id, sessionId: null, toolCallId: 'call-1', toolName: 'shell', args: {}, replay: 'unsafe' })

      await runner.recoverTasks(() => mockProvider, mockProvider)

      expect(journal.listForTask(crashed.id)).toEqual([])
      expect(journal.listForTask(finished.id)).toEqual([])
    })
  })

  describe('systematic loop detection', () => {
    const failingEditArgs = { path: 'script.py', edits: [{ oldText: 'missing', newText: 'replacement' }] }
    const failingEditResult = {
      content: [{ type: 'text', text: 'Could not find edits[0].oldText in script.py. The text must match exactly.' }],
      details: { error: true },
    }

    async function startTaskWithLoopDetection(sessionId: string) {
      runner.dispose()
      runner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey: async () => 'test-key',
        tools: [],
        memoryDir: undefined,
        onTaskComplete: (taskId: string, injection: string) => {
          onTaskCompleteCalls.push({ taskId, injection })
        },
        sessionManager,
        loopDetection: { enabled: true, method: 'systematic', maxConsecutiveFailures: 3 },
      })

      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      let subscribeFn: ((event: unknown) => void) | null = null
      const abort = vi.fn()
      MockAgent.mockImplementationOnce(() => ({
        subscribe: vi.fn((fn: (event: unknown) => void) => {
          subscribeFn = fn
          return () => { subscribeFn = null }
        }),
        prompt: vi.fn(() => new Promise<void>(() => {})),
        abort,
        state: { messages: [] },
      }))

      const task = store.create({ name: 'Looping Task', prompt: 'work', triggerType: 'agent', sessionId })
      await runner.startTask(task, mockProvider)
      expect(subscribeFn).not.toBeNull()

      let callIndex = 0
      const emitToolCall = (toolName: string, args: unknown, result: unknown, isError = false): void => {
        const toolCallId = `call-${++callIndex}`
        subscribeFn!({ type: 'tool_execution_start', toolCallId, toolName, args })
        subscribeFn!({ type: 'tool_execution_end', toolCallId, toolName, result, isError })
      }
      return { task, abort, emitToolCall }
    }

    it('fails the task when a tool keeps returning the same error result without the isError flag', async () => {
      const { task, abort, emitToolCall } = await startTaskWithLoopDetection('loop-details-error-session')

      emitToolCall('file_edit', failingEditArgs, failingEditResult)
      emitToolCall('file_edit', failingEditArgs, failingEditResult)
      expect(store.getById(task.id)!.status).toBe('running')

      emitToolCall('file_edit', failingEditArgs, failingEditResult)

      const row = store.getById(task.id)!
      expect(row.status).toBe('failed')
      expect(row.errorMessage).toBe('Loop detected (systematic): Tool "file_edit" produced the same error 3 consecutive times')
      expect(abort).toHaveBeenCalled()
      expect(onTaskCompleteCalls.some(call => call.taskId === task.id && call.injection.includes('Loop detected'))).toBe(true)
    })

    it('keeps the task running when identical tool calls succeed', async () => {
      const { task, abort, emitToolCall } = await startTaskWithLoopDetection('loop-success-session')
      const okResult = { content: [{ type: 'text', text: 'ok' }], details: { exitCode: 0 } }

      for (let i = 0; i < 5; i++) emitToolCall('shell', { command: 'ls' }, okResult)

      expect(store.getById(task.id)!.status).toBe('running')
      expect(abort).not.toHaveBeenCalled()
    })

    it('logs tool results that report details.error as errors in tool_calls', async () => {
      const { emitToolCall } = await startTaskWithLoopDetection('loop-status-session')

      emitToolCall('file_read', { path: 'a.txt' }, { content: [{ type: 'text', text: 'hello' }], details: {} })
      emitToolCall('file_edit', failingEditArgs, failingEditResult)

      const rows = db.prepare('SELECT tool_name, status FROM tool_calls WHERE session_id = ? ORDER BY id').all('loop-status-session')
      expect(rows).toEqual([
        { tool_name: 'file_read', status: 'success' },
        { tool_name: 'file_edit', status: 'error' },
      ])
    })
  })

  describe('TASKS.md background task guidelines injection', () => {
    let configTmpDir: string
    let originalDataDir: string | undefined

    beforeEach(() => {
      originalDataDir = process.env.DATA_DIR
      configTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-tasks-md-'))
      process.env.DATA_DIR = configTmpDir
    })

    afterEach(() => {
      if (originalDataDir === undefined) {
        delete process.env.DATA_DIR
      } else {
        process.env.DATA_DIR = originalDataDir
      }
      try { fs.rmSync(configTmpDir, { recursive: true, force: true }) } catch {
        // Cleanup failures should not mask the test result.
      }
    })

    async function captureSystemPromptForTask(): Promise<string> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>

      type Captured = { initialState: { systemPrompt: string } }
      const captured: { value: Captured | null } = { value: null }
      const messages: unknown[] = []
      MockAgent.mockImplementationOnce((options: unknown) => {
        captured.value = options as Captured
        return {
          subscribe: vi.fn(() => () => {}),
          prompt: vi.fn(async () => {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
            })
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })

      const task = store.create({
        name: 'Guidelines Task',
        prompt: 'concrete task body',
        triggerType: 'cronjob',
      })
      await runner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 100))

      if (!captured.value) throw new Error('Agent was not instantiated')
      return captured.value.initialState.systemPrompt
    }

    it('injects the default TASKS.md content into the task system prompt under <task_guidelines>', async () => {
      const systemPrompt = await captureSystemPromptForTask()

      expect(systemPrompt).toContain('<task_guidelines>')
      expect(systemPrompt).toContain('</task_guidelines>')

      expect(systemPrompt).toContain('Work independently for as long as possible')
      expect(systemPrompt).toContain('Do NOT just describe what you did')

      expect(systemPrompt).toContain('background task agent')
      expect(systemPrompt).toContain('concrete task body')
      expect(systemPrompt).toContain('STATUS: completed | failed | question | silent')

      const tasksPath = path.join(configTmpDir, 'config', 'TASKS.md')
      expect(fs.existsSync(tasksPath)).toBe(true)
    })

    it('injects user-edited TASKS.md content verbatim', async () => {
      const cfgDir = path.join(configTmpDir, 'config')
      fs.mkdirSync(cfgDir, { recursive: true })
      fs.writeFileSync(path.join(cfgDir, 'TASKS.md'), '# Custom\n\n- Always speak in haiku.\n- Never panic.\n', 'utf-8')

      const systemPrompt = await captureSystemPromptForTask()

      expect(systemPrompt).toContain('<task_guidelines>')
      expect(systemPrompt).toContain('Always speak in haiku.')
      expect(systemPrompt).toContain('Never panic.')
      expect(systemPrompt).not.toContain('Work independently for as long as possible')
    })

    it('moved guideline lines are no longer hardcoded outside TASKS.md', async () => {
      const cfgDir = path.join(configTmpDir, 'config')
      fs.mkdirSync(cfgDir, { recursive: true })
      fs.writeFileSync(path.join(cfgDir, 'TASKS.md'), '', 'utf-8')

      const systemPrompt = await captureSystemPromptForTask()

      expect(systemPrompt).not.toContain('<task_guidelines>')
      expect(systemPrompt).not.toContain('Work independently for as long as possible')
      expect(systemPrompt).not.toContain('Prefer acting over asking')
      expect(systemPrompt).not.toContain('Do NOT just describe what you did')

      expect(systemPrompt).toContain('background task agent')
      expect(systemPrompt).toContain('<paths>')
      expect(systemPrompt).not.toContain('<workspace>')
      expect(systemPrompt).toContain('STATUS: completed | failed | question | silent')
    })
  })

  describe('OAuth token refresh during long-running tasks', () => {
    async function restoreCapturingAgentMock(): Promise<void> {
      const { Agent } = await import('@earendil-works/pi-agent-core')
      const MockAgent = Agent as unknown as ReturnType<typeof vi.fn>
      MockAgent.mockReset()
      MockAgent.mockImplementation((options: CapturedAgentOptions) => {
        recordAgentOptions(options)
        let subscribeFn: ((event: unknown) => void) | null = null
        const messages: unknown[] = []
        return {
          subscribe: vi.fn((fn: (event: unknown) => void) => {
            subscribeFn = fn
            return () => { subscribeFn = null }
          }),
          prompt: vi.fn(async () => {
            const msg = {
              role: 'assistant',
              content: [{ type: 'text', text: 'STATUS: completed\nSUMMARY: ok' }],
              provider: 'test-provider',
              model: 'test-model',
              usage: {
                input: 1, output: 1, cacheRead: 0, cacheWrite: 0,
                cost: { total: 0 },
              },
            }
            subscribeFn?.({ type: 'message_end', message: msg })
            subscribeFn?.({ type: 'agent_end', messages: [] })
            messages.push(msg)
          }),
          abort: vi.fn(),
          state: { get messages() { return messages } },
        }
      })
    }

    it('PiAgent.getApiKey re-resolves on every call instead of capturing once', async () => {
      await restoreCapturingAgentMock()
      resetAgentOptions()
      let getApiKeyCallCount = 0
      const apiKeys = ['key-fresh-1', 'key-fresh-2', 'key-fresh-3']
      const getApiKey = vi.fn(async () => apiKeys[getApiKeyCallCount++] ?? 'key-fallback')

      const customRunner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey,
        tools: [],
        memoryDir: undefined,
        onTaskComplete: () => {},
        sessionManager,
      })

      const task = store.create({
        name: 'OAuth task',
        prompt: 'Do work',
        triggerType: 'agent',
      })
      await customRunner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))

      expect(getApiKey).toHaveBeenCalledTimes(1)
      const captured = getCapturedAgentOptions()
      const capturedGetApiKey = captured.getApiKey
      if (!capturedGetApiKey) throw new Error('getApiKey missing on captured options')

      const k1 = await capturedGetApiKey()
      const k2 = await capturedGetApiKey()
      expect(k1).toBe('key-fresh-2')
      expect(k2).toBe('key-fresh-3')
      expect(getApiKey).toHaveBeenCalledTimes(3)

      customRunner.dispose()
    })

    it('PiAgent.getApiKey routes through getProviderById when available so refreshed OAuth credentials on disk are picked up', async () => {
      await restoreCapturingAgentMock()
      resetAgentOptions()
      const providerSnapshots: ProviderConfig[] = [
        { ...mockProvider, apiKey: 'snapshot-1' },
        { ...mockProvider, apiKey: 'snapshot-2' },
      ]
      let snapshotIdx = 0
      const getProviderById = vi.fn((id: string) => {
        if (id !== mockProvider.id) return null
        return providerSnapshots[Math.min(snapshotIdx++, providerSnapshots.length - 1)]
      })
      const getApiKey = vi.fn(async (p: ProviderConfig) => p.apiKey)

      const customRunner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey,
        getProviderById,
        tools: [],
        memoryDir: undefined,
        onTaskComplete: () => {},
        sessionManager,
      })

      const task = store.create({
        name: 'OAuth task with refresh',
        prompt: 'Do work',
        triggerType: 'agent',
      })
      await customRunner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))

      const captured = getCapturedAgentOptions()
      const capturedGetApiKey = captured.getApiKey
      if (!capturedGetApiKey) throw new Error('getApiKey missing on captured options')
      const k1 = await capturedGetApiKey()
      const k2 = await capturedGetApiKey()
      expect(k1).toBe('snapshot-1')
      expect(k2).toBe('snapshot-2')
      expect(getProviderById).toHaveBeenCalledWith(mockProvider.id)
      expect(getProviderById).toHaveBeenCalledTimes(2)

      customRunner.dispose()
    })

    it('PiAgent.getApiKey falls back to the last known good key when refresh throws', async () => {
      await restoreCapturingAgentMock()
      resetAgentOptions()
      let calls = 0
      const getApiKey = vi.fn(async () => {
        calls++
        if (calls === 1) return 'initial-good-key'
        throw new Error('OAuth refresh exploded')
      })

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const customRunner = new TaskRunner({
        db,
        buildModel: () => ({} as ReturnType<TaskRunnerOptions['buildModel']>),
        getApiKey,
        tools: [],
        memoryDir: undefined,
        onTaskComplete: () => {},
        sessionManager,
      })

      const task = store.create({
        name: 'OAuth task with broken refresh',
        prompt: 'Do work',
        triggerType: 'agent',
      })
      await customRunner.startTask(task, mockProvider)
      await new Promise(resolve => setTimeout(resolve, 50))

      const captured = getCapturedAgentOptions()
      const capturedGetApiKey = captured.getApiKey
      if (!capturedGetApiKey) throw new Error('getApiKey missing on captured options')
      const k = await capturedGetApiKey()
      expect(k).toBe('initial-good-key')
      expect(errSpy).toHaveBeenCalled()

      errSpy.mockRestore()
      customRunner.dispose()
    })
  })
})
