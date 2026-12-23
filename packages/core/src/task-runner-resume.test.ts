import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { TaskStore } from './task-store.js'
import { TaskRunner } from './task-runner.js'
import { SessionManager } from './session-manager.js'
import type { ProviderConfig } from './provider-config.js'

const faux = vi.hoisted(() => ({
  core: null as ReturnType<typeof createFauxCore> | null,
}))

// Only the provider stream is faked: the agent, usage events and cost
// calculation stay real, because that is the path a resumed task crashed in.
vi.mock('./provider-config.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    buildStreamFn: vi.fn(() => (...args: Parameters<ReturnType<typeof createFauxCore>['streamSimple']>) =>
      faux.core!.streamSimple(...args)),
  }
})

const COST_PER_MILLION = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }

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

describe('TaskRunner resume with a real agent', () => {
  let db: Database
  let dbPath: string
  let runner: TaskRunner
  let store: TaskStore

  beforeEach(() => {
    dbPath = path.join(os.tmpdir(), `axiom-task-resume-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
    db = initDatabase(dbPath)
    store = new TaskStore(db)
    faux.core = createFauxCore({ models: [{ id: 'faux-model', cost: COST_PER_MILLION }] })
    runner = new TaskRunner({
      db,
      buildModel: () => faux.core!.getModel(),
      getApiKey: async () => 'test-key',
      tools: [],
      onTaskComplete: () => {},
      sessionManager: new SessionManager({ db }),
    })
  })

  afterEach(() => {
    runner.dispose()
    db.close()
    fs.rmSync(dbPath, { force: true })
    faux.core = null
  })

  it('completes after several questions and bills every turn with the model of the task', async () => {
    faux.core!.setResponses([
      fauxAssistantMessage('STATUS: question\nSUMMARY: Which colour?'),
      fauxAssistantMessage('STATUS: question\nSUMMARY: Which size?'),
      fauxAssistantMessage('STATUS: completed\nSUMMARY: Painted it blue'),
    ])

    const task = store.create({ name: 'Paint', prompt: 'Paint the shed.', triggerType: 'agent' })
    await runner.startTask(task, provider)
    await vi.waitFor(() => expect(store.getById(task.id)?.status).toBe('paused'))

    const answers = ['blue', 'large']
    for (const [index, answer] of answers.entries()) {
      expect(await runner.resumeTask(task.id, answer)).toBe(true)
      const expected = index === answers.length - 1 ? 'completed' : 'paused'
      await vi.waitFor(() => expect(runner.isRunning(task.id)).toBe(false))
      expect(store.getById(task.id)).toMatchObject({ status: expected, errorMessage: null })
    }

    const finished = store.getById(task.id)!
    expect(finished.resultSummary).toBe('Painted it blue')

    const usage = db.prepare(`
      SELECT prompt_tokens AS input, completion_tokens AS output, cache_read AS cacheRead,
             cache_write AS cacheWrite, estimated_cost AS cost
      FROM token_usage WHERE session_id = ? ORDER BY id
    `).all(finished.sessionId) as { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }[]
    expect(usage).toHaveLength(3)
    for (const turn of usage) {
      const expectedCost = (turn.input * COST_PER_MILLION.input + turn.output * COST_PER_MILLION.output
        + turn.cacheRead * COST_PER_MILLION.cacheRead + turn.cacheWrite * COST_PER_MILLION.cacheWrite) / 1_000_000
      expect(expectedCost).toBeGreaterThan(0)
      expect(turn.cost).toBeCloseTo(expectedCost, 12)
    }
    expect(finished.estimatedCost).toBeCloseTo(usage.reduce((sum, turn) => sum + turn.cost, 0), 12)
  })
})
