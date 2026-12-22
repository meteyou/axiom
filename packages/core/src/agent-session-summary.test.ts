/**
 * Tests for generateSessionSummary (session-end daily log with open threads).
 *
 * We test the behavior through the SessionManager + AgentCore integration:
 * the summary returned from generateSessionSummary is written verbatim to the
 * daily file, so we verify both the LLM prompt content and the output format.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// ── Mocks must be hoisted before any imports that load the mocked modules ─────

vi.mock('./memory.js', () => ({
  ensureMemoryStructure: vi.fn(),
  ensureConfigStructure: vi.fn(),
  assembleSystemPromptWithSections: vi.fn(() => ({ prompt: 'test system prompt', sections: [] })),
  appendToDailyFile: vi.fn(),
  getMemoryDir: vi.fn(() => '/tmp/test-memory'),
}))

vi.mock('./config.js', () => ({
  ensureConfigTemplates: vi.fn(),
  loadConfig: vi.fn(() => ({})),
  getConfigDir: vi.fn(() => '/tmp/test-config'),
}))

vi.mock('./provider-config.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    getApiKeyForProvider: vi.fn().mockResolvedValue('test-key'),
    buildModel: vi.fn().mockReturnValue({ id: 'mock-model' }),
    loadProvidersDecrypted: vi.fn().mockReturnValue({ providers: [] }),
    estimateCost: vi.fn().mockReturnValue(0),
  }
})

vi.mock('./skill-config.js', () => ({
  loadSkills: vi.fn().mockReturnValue({ skills: [] }),
  getSkillDecrypted: vi.fn(),
}))

vi.mock('./web-tools.js', () => ({
  createBuiltinWebTools: vi.fn(() => []),
}))

vi.mock('./stt-tool.js', () => ({
  TRANSCRIBE_AUDIO_TOOL_NAME: 'audio_transcribe',
  createTranscribeAudioTools: vi.fn(() => []),
}))

vi.mock('./stt.js', () => ({
  loadSttSettings: vi.fn().mockReturnValue({ enabled: false }),
}))

vi.mock('./agent-skills.js', () => ({
  createAgentSkillTools: vi.fn(() => []),
  getAgentSkillsForPrompt: vi.fn(() => []),
  getAgentSkillsCount: vi.fn(() => 0),
  getAgentSkillsDir: vi.fn(() => '/tmp/test-agent-skills'),
  trackAgentSkillUsage: vi.fn(),
  currentPlatform: vi.fn(() => 'linux'),
}))

vi.mock('./workspace.js', () => ({
  getWorkspaceDir: vi.fn(() => '/tmp/test-workspace'),
}))

vi.mock('./token-logger.js', () => ({
  logTokenUsage: vi.fn(),
  logToolCall: vi.fn(),
}))

// Mock pi-ai completeSimple so we can control LLM responses
vi.mock('./pi-models.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>
  return {
    ...original,
    completeSimple: vi.fn(),
    releaseProviderSession: vi.fn(),
  }
})

// ── Imports after mocks ────────────────────────────────────────────────────────

import { AgentCore } from './agent.js'
import { initDatabase } from './database.js'
import type { Database } from './database.js'
import { completeSimple, releaseProviderSession } from './pi-models.js'
import { appendToDailyFile } from './memory.js'
import { logTokenUsage } from './token-logger.js'
import type { SessionManager } from './session-manager.js'

const mockCompleteSimple = vi.mocked(completeSimple)
const mockAppendToDailyFile = vi.mocked(appendToDailyFile)

// ── Helpers ────────────────────────────────────────────────────────────────────

function makeModel() {
  return {
    id: 'gpt-4o',
    name: 'GPT-4o',
    api: 'openai-completions' as const,
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    reasoning: false,
    input: ['text' as const, 'image' as const],
    cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
  }
}

function makeCompleteSimpleResponse(text: string) {
  return {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text }],
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    model: 'gpt-4o',
    api: 'openai-completions' as const,
    provider: 'openai',
    stopReason: 'stop' as const,
    timestamp: Date.now(),
  }
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('generateSessionSummary — open threads prompt', () => {
  let db: Database
  let tmpDir: string
  let memoryDir: string

  beforeEach(() => {
    tmpDir = path.join(os.tmpdir(), `axiom-summary-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    memoryDir = path.join(tmpDir, 'memory')
    fs.mkdirSync(path.join(memoryDir, 'daily'), { recursive: true })

    db = initDatabase(':memory:')
    mockCompleteSimple.mockReset()
    mockAppendToDailyFile.mockReset()
  })

  afterEach(() => {
    if (db) db.close()
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('sends conversation history to completeSimple', async () => {
    mockCompleteSimple.mockResolvedValueOnce(
      makeCompleteSimpleResponse('Discussed Docker deployment options.')
    )

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    // Access private method via type cast
    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: How do I deploy with Docker?\nAssistant: Use docker compose up.')

    expect(mockCompleteSimple).toHaveBeenCalledOnce()
    const [, callOptions, requestOptions] = mockCompleteSimple.mock.calls[0]
    expect(callOptions.messages[0].content).toContain('How do I deploy with Docker?')
    // claude-sonnet-5 answers a request carrying `temperature` with a 400.
    expect(requestOptions).not.toHaveProperty('temperature')
    expect(summary).toBe('Discussed Docker deployment options.')
  })

  it('books the summary call on the summarized session', async () => {
    mockCompleteSimple.mockResolvedValueOnce(makeCompleteSimpleResponse('Short chat.'))
    const agent = new AgentCore({ model: makeModel(), apiKey: 'sk-test', db, tools: [], memoryDir })

    await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('session-42', 'User: hi')

    expect(vi.mocked(logTokenUsage)).toHaveBeenCalledWith(db, expect.objectContaining({
      model: 'gpt-4o',
      promptTokens: 100,
      completionTokens: 50,
      sessionId: 'session-42',
    }))
  })

  it('returns no summary when the provider rejects the request', async () => {
    mockCompleteSimple.mockResolvedValueOnce({
      ...makeCompleteSimpleResponse(''),
      content: [],
      stopReason: 'error' as const,
      errorMessage: '400 `temperature` is deprecated for this model.',
    })

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: tell me a story\nAssistant: Once upon a time...')

    // Must not fabricate a summary — an "Empty session." placeholder would be
    // written to the daily memory file as if the conversation had no content.
    expect(summary).toBe('')
    expect(mockAppendToDailyFile).not.toHaveBeenCalled()
  })

  it('prompt instructs LLM to add ### Open Threads section for unresolved items', async () => {
    mockCompleteSimple.mockResolvedValueOnce(
      makeCompleteSimpleResponse('Discussed PR workflow.\n\n### Open Threads\n- PR for PDF upload not yet merged')
    )

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const [, callOptions] = await (async () => {
      await (agent as unknown as {
        generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
      }).generateSessionSummary('user1', 'User: Can you start the PR for PDF upload?\nAssistant: I started the PR.')
      return mockCompleteSimple.mock.calls[0]
    })()

    // The system prompt must mention "Open Threads" (English, not the legacy German label)
    expect(callOptions.systemPrompt).toContain('Open Threads')
    expect(callOptions.systemPrompt).not.toContain('Offene Fäden')
    // The system prompt must explain what counts as open
    expect(callOptions.systemPrompt).toContain('work the user explicitly requested that is still unfinished')
    expect(callOptions.systemPrompt).toContain('questions the user asked that were not answered')
    expect(callOptions.systemPrompt).toContain('offers or suggestions by the assistant that the user did not take up')
    expect(callOptions.systemPrompt).toContain('resolved later in the same session')
    // The system prompt must prohibit empty sections
    expect(callOptions.systemPrompt).toContain('empty')
    // The system prompt must forbid leaking activity-log headings into the output
    expect(callOptions.systemPrompt).toContain('# Activity Log')
    // The system prompt must forbid horizontal rule separators
    expect(callOptions.systemPrompt).toContain('---')
  })

  it('returns summary with open threads section when LLM includes it', async () => {
    const llmOutput = 'Discussed PR for PDF upload extraction and open threads feature.\n\n### Open Threads\n- PR for PDF-upload-extraction started, result not yet confirmed\n- Open threads feature discussed, PR not yet started'
    mockCompleteSimple.mockResolvedValueOnce(makeCompleteSimpleResponse(llmOutput))

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: Lets work on two things...\nAssistant: Sure.')

    expect(summary).toBe(llmOutput)
    expect(summary).toContain('### Open Threads')
    expect(summary).toContain('PR for PDF-upload-extraction started')
  })

  it('returns summary without open threads section when LLM omits it', async () => {
    const llmOutput = 'Answered question about Docker compose syntax. No open items.'
    mockCompleteSimple.mockResolvedValueOnce(makeCompleteSimpleResponse(llmOutput))

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: What does --build do?\nAssistant: It rebuilds images.')

    expect(summary).toBe(llmOutput)
    expect(summary).not.toContain('### Open Threads')
  })

  it('returns "Empty session." when no conversation history is provided', async () => {
    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', undefined)

    expect(summary).toBe('Empty session.')
    expect(mockCompleteSimple).not.toHaveBeenCalled()
  })

  it('returns no summary when completeSimple throws', async () => {
    mockCompleteSimple.mockRejectedValueOnce(new Error('LLM unavailable'))

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: Hello\nAssistant: Hi')

    expect(summary).toBe('')
    expect(mockAppendToDailyFile).not.toHaveBeenCalled()
  })

  it('uses a single completeSimple call (no second call for open threads)', async () => {
    mockCompleteSimple.mockResolvedValue(
      makeCompleteSimpleResponse('Activity log text.\n\n### Open Threads\n- Something open')
    )

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: Start a task\nAssistant: Task started.')

    // Must be exactly one LLM call — not two
    expect(mockCompleteSimple).toHaveBeenCalledTimes(1)
  })

  it('daily file entry contains both activity and open threads when present', async () => {
    // Use real appendToDailyFile logic by using a real SessionManager + fake summarizer
    // We verify by checking the summary text that gets written
    const llmOutput = 'Reviewed PR structure and discussed open threads feature.\n\n### Open Threads\n- Open threads feature: PR not yet created'
    mockCompleteSimple.mockResolvedValueOnce(makeCompleteSimpleResponse(llmOutput))

    const agent = new AgentCore({
      model: makeModel(),
      apiKey: 'sk-test',
      db,
      tools: [],
      memoryDir,
    })

    const summary = await (agent as unknown as {
      generateSessionSummary: (sessionId: string, history?: string) => Promise<string>
    }).generateSessionSummary('user1', 'User: Lets discuss the feature\nAssistant: Sure, two parts...')

    // The summary is written verbatim inside the ## HH:MM block in session-manager.ts
    // Verify the structure is correct for downstream use
    expect(summary).toMatch(/^Reviewed PR structure/)
    expect(summary).toContain('\n\n### Open Threads\n')
    expect(summary).toContain('- Open threads feature: PR not yet created')
  })
})

describe('session end releases pooled provider resources', () => {
  let db: Database

  beforeEach(() => {
    db = initDatabase(':memory:')
    vi.mocked(releaseProviderSession).mockReset()
  })

  afterEach(() => {
    db.close()
  })

  function createAgent() {
    const agent = new AgentCore({ model: makeModel(), apiKey: 'sk-test', db, tools: [] })
    const internals = agent as unknown as { sessionManager: SessionManager; runtimes: Map<string, { interactiveSessionId: string | null }> }
    return { agent, internals }
  }

  it('releases the ended chat session id', async () => {
    const { agent, internals } = createAgent()
    const session = internals.sessionManager.getOrCreateSession('user1', 'web')

    await agent.resetSession('user1')

    expect(releaseProviderSession).toHaveBeenCalledWith(session.id)
  })

  it('does not release a session that is still serving a turn', async () => {
    const { agent, internals } = createAgent()
    const session = internals.sessionManager.getOrCreateSession('user1', 'web')
    agent.getRuntimeStateSnapshot('user1')
    internals.runtimes.get('user1')!.interactiveSessionId = session.id

    await agent.resetSession('user1')

    expect(releaseProviderSession).not.toHaveBeenCalledWith(session.id)
  })
})
