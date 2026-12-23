import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { createTaskRuntime } from './task-runtime.js'
import type { TaskRuntimeBoundary } from './task-runtime.js'
import type { TaskOverrides } from './task-runner.js'
import { TaskStore } from './task-store.js'
import type { CreateTaskInput, Task } from './task-store.js'
import { ScheduledTaskStore } from './scheduled-task-store.js'
import { SessionManager } from './session-manager.js'
import { TOOL_NAMES_FORMAT_VERSION } from './contracts/tool-names.js'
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
  id: 'gateway-id',
  name: 'Custom Gateway',
  type: 'openai-completions',
  providerType: 'custom-openai-completions',
  provider: 'custom',
  baseUrl: 'https://llm.example.com/v1',
  apiKey: 'test-key',
  enabledModels: ['default-model', 'pinned-model'],
  models: [],
  status: 'connected',
  authMethod: 'api-key',
}
const pinnedProvider: ProviderConfig = { ...provider, enabledModels: ['pinned-model'] }

interface ModelRequest {
  model: string
  text: string
  tools: string[]
}

describe('task recovery after a restart', () => {
  let db: Database
  let dataDir: string
  let store: TaskStore
  let runtime: TaskRuntimeBoundary
  let requests: ModelRequest[]
  let notifications: { taskId: string; injection: string }[]
  /** What the model does: hang in a tool call until the "crash", or finish. */
  let respond: 'hang' | 'finish'

  function tool(name: string, execute: AgentTool['execute']): AgentTool {
    return { name, label: name, description: name, parameters: Type.Object({}), execute }
  }

  function bootRuntime(): void {
    runtime = createTaskRuntime({
      db,
      runner: {
        buildModel: config => faux.core!.getModel(config.enabledModels![0])!,
        getApiKey: async () => 'test-key',
        tools: [
          tool('shell', () => new Promise(() => {})),
          tool('email_send', async () => ({ content: [], details: {} })),
        ],
        onTaskComplete: (taskId, injection) => { notifications.push({ taskId, injection }) },
        sessionManager: new SessionManager({ db }),
        defaultMaxDurationMinutes: 60,
      },
      scheduler: { getDefaultProvider: () => provider, resolveProvider: () => provider },
    })
  }

  /** The process is gone without any cleanup: rows stay as they are and nothing reports back. */
  function crashAndReboot(): void {
    const before = db.prepare('SELECT * FROM tasks').all()
    runtime.dispose()
    expect(db.prepare('SELECT * FROM tasks').all()).toEqual(before)
    notifications = []
    requests = []
    bootRuntime()
  }

  async function startInterruptibleTask(input: Partial<CreateTaskInput> = {}, overrides?: TaskOverrides): Promise<Task> {
    respond = 'hang'
    const task = runtime.tasks.create({ name: 'Release', prompt: 'Ship the release.', triggerType: 'agent', ...input })
    await runtime.tasks.start(task, pinnedProvider, overrides)
    await waitForInterruptedShellCall(task.id)
    return runtime.tasks.getById(task.id)!
  }

  async function waitForInterruptedShellCall(taskId: string): Promise<void> {
    await vi.waitFor(() => expect(
      db.prepare("SELECT 1 FROM task_tool_journal WHERE task_id = ? AND status = 'started'").get(taskId),
    ).toBeDefined())
  }

  const recover = () => runtime.tasks.recover(id => id === provider.id ? provider : null)

  function resumedTask(originalId: string): Task {
    const summary = runtime.tasks.getById(originalId)!.resultSummary!
    return runtime.tasks.getById(summary.replace('server restart — task being resumed as ', ''))!
  }

  function expectNotResumed(task: Task, reason: string): void {
    const after = runtime.tasks.getById(task.id)!
    expect(after).toMatchObject({ status: 'failed', resultStatus: 'failed' })
    expect(after.errorMessage).toBe(`Interrupted by a server restart and not resumed: ${reason}`)
    expect(after.resultSummary).toBe(after.errorMessage)
    expect(notifications.map(n => n.taskId)).toEqual([task.id])
    expect(notifications[0].injection).toContain(reason)
    expect(requests).toEqual([])
    expect(runtime.tasks.list({ status: 'running' })).toEqual([])
  }

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-task-recovery-'))
    vi.stubEnv('DATA_DIR', dataDir)
    db = initDatabase(path.join(dataDir, 'test.db'))
    store = new TaskStore(db)
    requests = []
    notifications = []
    faux.core = createFauxCore({ models: [{ id: 'default-model' }, { id: 'pinned-model' }] })
    faux.core.setResponses(Array.from({ length: 20 }, () => (context: TranscriptContext, _options: unknown, _state: unknown, model: { id: string }) => {
      const system = context.messages.filter(message => message.role === 'system')
      requests.push({
        model: model.id,
        text: JSON.stringify(context.messages),
        tools: system.flatMap(message => message.toolsAdded ?? []).map(added => added.name),
      })
      return respond === 'hang'
        ? fauxAssistantMessage(fauxToolCall('shell', {}), { stopReason: 'toolUse' })
        : fauxAssistantMessage('STATUS: completed\nSUMMARY: Released')
    }))
    bootRuntime()
  })

  afterEach(() => {
    runtime.dispose()
    db.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
    vi.unstubAllEnvs()
    faux.core = null
  })

  it('resumes with the original restrictions, prompt, skills and pinned model', async () => {
    fs.mkdirSync(path.join(dataDir, 'skills_agent', 'release'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'skills_agent', 'release', 'SKILL.md'), 'Always tag the release.')
    const interrupted = await startInterruptibleTask({}, {
      toolsOverride: JSON.stringify(['email_send']),
      toolsOverrideVersion: TOOL_NAMES_FORMAT_VERSION,
      systemPromptOverride: 'You only handle releases.',
      attachedSkills: ['release'],
    })
    expect(requests[0].tools).toContain('shell')

    crashAndReboot()
    respond = 'finish'
    expect(await recover()).toEqual({ resumed: 1, failed: 0 })
    await vi.waitFor(() => expect(notifications).toHaveLength(1))

    expect(resumedTask(interrupted.id)).toMatchObject({
      status: 'completed', resultSummary: 'Released', model: 'pinned-model', provider: provider.name,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0].model).toBe('pinned-model')
    expect(requests[0].tools).toContain('shell')
    expect(requests[0].tools).not.toContain('email_send')
    expect(requests[0].text).toContain('You only handle releases.')
    expect(requests[0].text).toContain('Always tag the release.')
    expect(requests[0].text).toContain('outcome UNKNOWN')
  })

  it.each([
    { what: 'was never recorded', runConfig: null },
    { what: 'is unreadable', runConfig: '{"providerId":"gateway-id"' },
    { what: 'has no overrides', runConfig: '{"providerId":"gateway-id"}' },
  ])('does not resume a task whose run configuration $what', async ({ runConfig }) => {
    const task = await startInterruptibleTask()
    db.prepare('UPDATE tasks SET run_config = ? WHERE id = ?').run(runConfig, task.id)

    crashAndReboot()
    expect(await recover()).toEqual({ resumed: 0, failed: 1 })

    expectNotResumed(task, 'its original tool restrictions are unknown.')
  })

  it('does not resume a task whose blocked tools use an outdated name format', async () => {
    const task = await startInterruptibleTask()
    store.saveRunConfig(task.id, {
      providerId: provider.id,
      overrides: { toolsOverride: '["send_email"]', toolsOverrideVersion: TOOL_NAMES_FORMAT_VERSION - 1 },
    })

    crashAndReboot()
    expect(await recover()).toEqual({ resumed: 0, failed: 1 })

    expect(resumedTask(task.id).errorMessage).toContain('Disabled-tool override cannot be applied')
    expect(requests).toEqual([])
    expect(notifications).toHaveLength(1)
  })

  it('stops resuming a task that keeps going down with the process', async () => {
    let current = await startInterruptibleTask()
    for (let restart = 1; restart <= 3; restart++) {
      crashAndReboot()
      expect(await recover()).toEqual({ resumed: 1, failed: 0 })
      current = resumedTask(current.id)
      expect(current.name).toBe('Release (resumed)')
      await waitForInterruptedShellCall(current.id)
    }

    crashAndReboot()
    expect(await recover()).toEqual({ resumed: 0, failed: 1 })
    expectNotResumed(current, 'it was already resumed 3 times.')
  })

  it.each(['cronjob', 'heartbeat', 'consolidation'] as const)('fails an interrupted %s run instead of resuming it', async (triggerType) => {
    const task = store.create({ name: 'Scheduled', prompt: 'p', triggerType, provider: provider.name, model: 'pinned-model' })
    store.saveRunConfig(task.id, { providerId: provider.id, overrides: {} })

    crashAndReboot()
    expect(await recover()).toEqual({ resumed: 0, failed: 1 })

    expectNotResumed(task, `${triggerType} runs are not continued after a restart.`)
  })

  it('closes the last run of an interrupted cronjob', async () => {
    const task = store.create({ name: 'Cron', prompt: 'p', triggerType: 'cronjob' })
    const schedules = new ScheduledTaskStore(db)
    const cronjob = schedules.create({ name: 'Cron', prompt: 'p', schedule: '0 9 * * *' })
    schedules.update(cronjob.id, { lastRunTaskId: task.id, lastRunStatus: 'running' })

    crashAndReboot()
    await recover()

    expect(schedules.getById(cronjob.id)!.lastRunStatus).toBe('failed')
  })

  it('does not switch to another model when the original one is gone', async () => {
    const task = await startInterruptibleTask()

    crashAndReboot()
    await runtime.tasks.recover(() => ({ ...provider, disabledModels: ['pinned-model'] }))

    expectNotResumed(task, 'its model "pinned-model" (provider "Custom Gateway") is no longer available.')
  })

  it('counts the max duration from the original start', async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace('T', ' ').slice(0, 19)
    const withinBudget = await startInterruptibleTask({ name: 'Within', maxDurationMinutes: 30 })
    const overBudget = await startInterruptibleTask({ name: 'Over', maxDurationMinutes: 30 })
    store.update(withinBudget.id, { startedAt: minutesAgo(20) })
    store.update(overBudget.id, { startedAt: minutesAgo(31) })
    const startedAt = store.getById(withinBudget.id)!.startedAt

    crashAndReboot()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      expect(await recover()).toEqual({ resumed: 1, failed: 1 })
      expect(store.getById(overBudget.id)!.errorMessage).toContain('its maximum duration has passed.')

      const resumed = resumedTask(withinBudget.id)
      expect(resumed).toMatchObject({ startedAt, maxDurationMinutes: 30 })
      await vi.advanceTimersByTimeAsync(9 * 60_000)
      expect(store.getById(resumed.id)!.status).toBe('running')
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      expect(store.getById(resumed.id)).toMatchObject({ status: 'failed', errorMessage: 'Max duration exceeded' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves tasks started by this process alone and recovers only once', async () => {
    const interrupted = await startInterruptibleTask()
    crashAndReboot()
    const own = await startInterruptibleTask({ name: 'Own' })

    expect(await recover()).toEqual({ resumed: 1, failed: 0 })
    expect(await recover()).toEqual({ resumed: 0, failed: 0 })

    const resumed = resumedTask(interrupted.id)
    expect(runtime.tasks.getRunningIds().sort()).toEqual([own.id, resumed.id].sort())
    await waitForInterruptedShellCall(resumed.id)
  })
})
