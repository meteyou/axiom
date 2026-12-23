import type { Agent as PiAgent, AgentEvent, AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Message, Model, Api, TextContent } from '@earendil-works/pi-ai'

import type { Database } from './database.js'
import { renderAttachedSkillsBlock } from './attached-skills.js'
import { buildTaskSystemPrompt } from './task-system-prompt.js'
import { createConsolidationTools } from './consolidation-tools.js'
import type { SettingsThinkingLevel } from './contracts/settings.js'
import { readBackgroundThinkingLevelFromConfig } from './thinking-level.js'
import { clampThinkingLevel } from './contracts/providers.js'
import { TaskStore } from './task-store.js'
import { TaskToolJournal } from './task-tool-journal.js'
import { getToolReplayPolicy } from './tool-replay.js'
import { TOOL_NAMES_FORMAT_VERSION } from './contracts/tool-names.js'
import { formatJournalRecoveryContext } from './task-recovery-prompt.js'
import type { Task, TaskResultStatus, TaskTriggerType } from './task-store.js'
import type { SessionManager, SessionType } from './session-manager.js'
import { logTokenUsage, logToolCall, SESSION_OWNER_NOT_DELETED } from './token-logger.js'
import { estimateCost, parseProviderModelId, getProviderDefaultModel, isProviderModelUsable } from './provider-config.js'
import type { ProviderConfig } from './provider-config.js'
import { releaseProviderSession } from './pi-models.js'
import { assertLlmResponseOk } from './llm-response.js'
import { createToolResultImageHook, omitToolResultStructuredContent, redactToolResultImages } from './llm-image.js'
import {
  CODEMODE_TOOL_NAME,
  createCodemodeTool,
  createNestedCallLogObserver,
  pruneCodemodeSpillFolder,
} from './codemode-tool.js'
import { getMcpConnectionManager, mcpCallerFor } from './mcp-connection-manager.js'
import { createMcpScriptToolSource } from './mcp-tools.js'
import { listMcpServersForPrompt } from './mcp-prompt-section.js'
import type { CodemodeNestedCallEnd, CodemodeNestedCallSnapshot } from './codemode-tool.js'
import {
  ToolCallTracker,
  isFailedToolResult,
  buildSmartDetectionPrompt,
  parseSmartDetectionResponse,
  resolveDetectionMethod,
  formatPeriodicStatusUpdate,
} from './loop-detection.js'
import type { LoopDetectionConfig, LoopDetectionResult } from './loop-detection.js'
import type { TaskEventBus } from './task-event-bus.js'
import { createAxiomAgent } from './agent-factory.js'
import { ContextCompactor, describeContextOverflow, withoutFailedAssistantTail } from './context-compactor.js'
import type { CompactionUsage } from './context-compactor.js'
import { estimateMessageTokens } from './compaction.js'
import type { ContextCompactionInfo } from './contracts/compaction.js'
import { formatContextCompactionContent, saveContextCompactionNotice } from './context-compaction-notice.js'
import {
  formatRetryScheduledContent,
  isRetryableTurnError,
  loadRetryPolicy,
  retryDelayMs,
  sleepUnlessAborted,
} from './turn-retry.js'
import { loadStallThresholds } from './provider-stall.js'
import { startStallWatchdog } from './stall-watchdog.js'
import type { StallWatchdog } from './stall-watchdog.js'
import { getBootstrapAdminId, isMultiUser, resolveUserScope } from './user-scope.js'
import type { UserScope } from './user-scope.js'

const MAX_STATUS_UPDATE_INTERVAL_MINUTES = 120

export function parseTaskTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null
  const ms = new Date(value.replace(' ', 'T') + 'Z').getTime()
  return Number.isFinite(ms) ? ms : null
}

function taskStartedAtMs(value: string | null | undefined): number {
  return parseTaskTimestampMs(value) ?? Date.now()
}

/**
 * Reads a cronjob's disabled-tool list. Lists are migrated once at boot, so a
 * wrong version or malformed list here is a bug; refusing the run keeps the
 * task from silently getting tools the user disabled.
 */
function parseDisabledTools(taskId: string, toolsOverride: string, version: number | null | undefined): string[] {
  let reason: string | undefined
  let parsed: unknown
  if (version !== TOOL_NAMES_FORMAT_VERSION) {
    reason = `tool-name format version ${version ?? 'missing'}, expected ${TOOL_NAMES_FORMAT_VERSION}`
  } else {
    try {
      parsed = JSON.parse(toolsOverride)
    } catch {
      reason = 'override is not valid JSON'
    }
  }
  if (reason === undefined && Array.isArray(parsed) && parsed.every((name): name is string => typeof name === 'string')) {
    return parsed
  }
  reason ??= 'override is not a list of tool names'
  console.error(`[task-runner] Task ${taskId}: ${reason}; refusing to run with an unverified tool list`)
  throw new Error(`Disabled-tool override cannot be applied: ${reason}`)
}

export interface TaskOverrides {
  /** JSON array of tool names to exclude (null = all enabled) */
  toolsOverride?: string | null
  /** Tool-name format of `toolsOverride`; a list on any other version than `TOOL_NAMES_FORMAT_VERSION` is refused. */
  toolsOverrideVersion?: number | null
  /** JSON array of skill names to exclude (null = all enabled) */
  skillsOverride?: string | null
  /** Custom system prompt — replaces default entirely when set */
  systemPromptOverride?: string | null
  /**
   * Names of agent skills (directories under `/data/skills_agent/<name>/`)
   * whose `SKILL.md` content is injected verbatim into the task system
   * prompt under an `<attached_skills>` block. Missing files are skipped
   * with a warning so the task still runs.
   */
  attachedSkills?: string[] | null
}

export interface TaskRunnerOptions {
  db: Database
  /** Function to build a Model from a provider config */
  buildModel: (provider: ProviderConfig) => Model<Api>
  /** Function to get API key for a provider */
  getApiKey: (provider: ProviderConfig) => Promise<string>
  /**
   * Builds the tools of one task agent, bound to the task owner's scope.
   * Neither this nor `tools` applies to memory consolidation tasks, which
   * always get the restricted set from `createConsolidationTools`.
   */
  createTools?: (context: { scope: UserScope; task: Task }) => AgentTool[]
  /** Fixed tools for task agents; used when `createTools` is not given. */
  tools?: AgentTool[]
  /** Memory directory reference for task agent system prompt */
  memoryDir?: string
  /** Callback when a task completes/fails — delivers the injection message */
  onTaskComplete: (taskId: string, injection: string) => void
  /** Callback when a task pauses with a question — delivers the injection message */
  onTaskPaused?: (taskId: string, injection: string) => void
  /** Callback for periodic status updates */
  /**
   * Periodic heartbeat callback. Fires every `statusUpdates.intervalMinutes`
   * minutes while a task is in the running map. Receives:
   *   - `taskId` / `statusMessage`: the task id and the legacy
   *     `<task_status type="periodic_update">…</task_status>` XML payload
   *     (kept for potential LLM-injection / logging consumers).
   *   - `details`: structured live metrics so non-LLM consumers
   *     (web UI, Telegram) don't have to regex-parse the XML string.
   */
  onStatusUpdate?: (
    taskId: string,
    statusMessage: string,
    details: {
      taskName: string
      runtimeMinutes: number
      toolCallCount: number
      totalTokens: number
    },
  ) => void
  /** Loop detection configuration */
  loopDetection?: LoopDetectionConfig
  /**
   * Periodic status-update configuration. When `enabled` is true and
   * `intervalMinutes > 0`, the runner calls `onStatusUpdate` every N
   * minutes for each running (and resumed) task. The default is disabled
   * so existing installations stay quiet until the operator opts in.
   */
  statusUpdates?: { enabled: boolean; intervalMinutes: number }
  /** Function to resolve a provider config by ID (for smart detection) */
  getProviderById?: (providerId: string) => ProviderConfig | null
  /** Optional event bus for streaming task execution events to WebSocket clients */
  taskEventBus?: TaskEventBus
  /**
   * Thinking level applied to every task agent (and the loop-detection agent).
   * Defaults to the `tasks.backgroundThinkingLevel` entry in `settings.json`, or
   * `off` if unavailable.
   */
  backgroundThinkingLevel?: SettingsThinkingLevel
  /**
   * SessionManager used to register every background session in the
   * `sessions` table with the correct `type` and `parent_session_id`.
   */
  sessionManager: SessionManager
  /**
   * Watchdog fallback applied when `task.maxDurationMinutes` is null.
   *
   * Many internal task creators (agent heartbeat, memory consolidation,
   * cronjobs, scheduled tasks) never set `maxDurationMinutes`, so without
   * a fallback a task whose LLM call hangs silently (no error, no return)
   * would sit at status='running' indefinitely. This option puts a hard
   * upper bound on those runs.
   *
   * Set to a positive number to enable; leave undefined for legacy "no
   * limit" behavior. The web-backend wires this to `tasks.maxDurationMinutes`
   * from settings.
   */
  defaultMaxDurationMinutes?: number
}

/**
 * Map a task trigger type to the session type stored in `sessions.type`.
 * - `triggerType='heartbeat'` -> `type='heartbeat'`
 * - `triggerType='consolidation'` -> `type='consolidation'`
 * - all other triggers (`user`, `agent`, `cronjob`) -> `type='task'`
 */
function triggerTypeToSessionType(triggerType: TaskTriggerType): SessionType {
  if (triggerType === 'heartbeat') return 'heartbeat'
  if (triggerType === 'consolidation') return 'consolidation'
  return 'task'
}

interface RunningTask {
  taskId: string
  sessionId: string
  agent: PiAgent
  compactor: ContextCompactor
  abortController: AbortController
  /** Watches the model stream while an attempt is running. */
  stallWatchdog: StallWatchdog | null
  /** `chat_messages` row of the latest assistant message, removed again when that message is retried. */
  lastAssistantRowId: number | null
  timeoutTimer: ReturnType<typeof setTimeout> | null
  promptTokens: number
  completionTokens: number
  cacheRead: number
  cacheWrite: number
  estimatedCost: number
  toolCallCount: number
  toolCallTimers: Map<string, number>
  toolCallArgs: Map<string, unknown>
  /** Tracker for loop detection */
  toolCallTracker: ToolCallTracker
  /** Codemode parents whose nested calls are recorded in the tracker; the parent call itself is then skipped so it cannot break the systematic detection window */
  codemodeParentsWithNestedCalls: Set<string>
  /** Timer for periodic status updates */
  statusUpdateTimer: ReturnType<typeof setInterval> | null
  /** When the task started running (for status update runtime calc) */
  startedAtMs: number
}

interface PausedTask {
  taskId: string
  agent: PiAgent
  compactor: ContextCompactor
  provider: ProviderConfig
  pausedAt: number
  promptTokens: number
  completionTokens: number
  cacheRead: number
  cacheWrite: number
  estimatedCost: number
  toolCallCount: number
}

/** Interval for cleaning up stale paused tasks (1 hour) */
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
/** Max time a task can remain paused before being cleaned up (24 hours) */
const MAX_PAUSE_DURATION_MS = 24 * 60 * 60 * 1000

/**
 * Parse the task agent's final output to extract status and summary.
 * Returns the FULL content after the SUMMARY: marker (multi-line) so that
 * detailed results are preserved and forwarded to the main agent.
 */
function parseTaskOutput(text: string): { status: TaskResultStatus; summary: string } {
  const statusMatch = text.match(/STATUS:\s*(completed|failed|question|silent)/i)
  const status = (statusMatch?.[1]?.toLowerCase() as TaskResultStatus) ?? 'completed'

  // Capture everything after SUMMARY: to end of string (greedy, no m-flag)
  const summaryMatch = text.match(/SUMMARY:\s*([\s\S]*)$/i)
  if (summaryMatch) {
    const summary = summaryMatch[1].trim()
    if (summary.length > 0) {
      return { status, summary }
    }
  }

  // Fallback: use the full text with STATUS line stripped (no length cap)
  const fullText = text
    .replace(/STATUS:\s*(completed|failed|question)\s*/i, '')
    .replace(/SUMMARY:\s*/i, '')
    .trim()

  return { status, summary: fullText || text.trim() }
}

/**
 * Text of the task agent's final answer. pi-agent resolves `prompt()` normally
 * even when the last turn produced no answer, so a provider error, an
 * output-token limit hit while the model was still reasoning, or a reasoning
 * model that stops after thinking only would otherwise be recorded as a
 * successful task with an empty summary. Those cases throw so the run is
 * recorded as failed with the reason.
 */
function readFinalAnswerText(agent: Pick<PiAgent, 'state'>): string {
  const lastAssistantMsg = [...agent.state.messages].reverse().find(
    (m) => 'role' in m && m.role === 'assistant'
  ) as AssistantMessage | undefined
  if (!lastAssistantMsg) throw new Error('The run produced no assistant response.')

  assertLlmResponseOk(lastAssistantMsg, 'Final turn failed')

  const answerText = lastAssistantMsg.content
    .filter((c): c is TextContent => c.type === 'text')
    .map(c => c.text)
    .join('')

  if (answerText.trim() !== '') return answerText

  const outputTokens = lastAssistantMsg.usage.output
  if (lastAssistantMsg.stopReason === 'length') {
    throw new Error(describeOutputLimitWithoutAnswer(agent.state.model, outputTokens))
  }
  throw new Error(
    `Model ${agent.state.model.id} ended its final turn without an answer `
    + `(stop reason: ${lastAssistantMsg.stopReason}, ${outputTokens} output tokens).`,
  )
}

function describeOutputLimitWithoutAnswer(model: Model<Api>, outputTokens: number): string {
  const reason = `Model ${model.id} hit its output token limit after ${outputTokens} tokens, before writing a final answer.`
  // pi-ai shrinks max_tokens below model.maxTokens only to fit the remaining
  // context window, so a smaller output means the context is (nearly) full.
  if (outputTokens >= model.maxTokens) return reason
  return `${reason} The request was capped to fit the configured context window of ${model.contextWindow} tokens; `
    + 'raise the model\'s context window in the provider settings if the model supports more.'
}

/**
 * A provider overflow error becomes a clear task failure. A length stop is
 * left to `readFinalAnswerText`, which already explains the window cap.
 */
function throwIfProviderOverflow(model: Model<Api>, message: AssistantMessage, cause: string): void {
  if (message.stopReason === 'error') throw new Error(describeContextOverflow(model, message, cause))
}

function lastAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'assistant') return message
  }
  return null
}

/**
 * Format a task injection message for the main agent
 */
export function formatTaskInjection(task: Task, durationMinutes: number): string {
  return `<task_injection task_id="${task.id}" task_name="${task.name}" status="${task.resultStatus ?? task.status}" trigger="${task.triggerType}" duration_minutes="${durationMinutes}" tokens_used="${task.promptTokens + task.completionTokens}">
${task.resultSummary ?? task.errorMessage ?? 'Task completed without summary.'}
</task_injection>`
}

/**
 * Task Runner — spawns and manages isolated PiAgent instances for background tasks
 */
export class TaskRunner {
  private store: TaskStore
  private journal: TaskToolJournal
  private db: Database
  private runningTasks: Map<string, RunningTask> = new Map()
  private pausedTasks: Map<string, PausedTask> = new Map()
  private options: TaskRunnerOptions
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private announcedCompactions = new Set<string>()

  constructor(options: TaskRunnerOptions) {
    this.options = options
    this.db = options.db
    this.store = new TaskStore(options.db)
    this.journal = new TaskToolJournal(options.db)

    this.cleanupTimer = setInterval(() => {
      this.cleanupStalePausedTasks()
      this.pruneToolJournal()
      pruneCodemodeSpillFolder()
    }, CLEANUP_INTERVAL_MS)
  }

  /**
   * Resolve the thinking level for a new task / loop-detection call. Options
   * passed to the runner win; otherwise we re-read settings.json on every
   * start so that live settings updates take effect without a restart.
   */
  private resolveBackgroundThinkingLevel(): SettingsThinkingLevel {
    return this.options.backgroundThinkingLevel
      ?? readBackgroundThinkingLevelFromConfig()
      ?? 'off'
  }

  /**
   * Whether a newly started task gets the `codemode` tool. Memory consolidation
   * is a fixed internal job and never gets it; otherwise it is on unless the
   * task's disabled tools list it.
   */
  resolveCodemodeEnabledForTask(task: Pick<Task, 'triggerType'>, disabledTools: readonly string[]): boolean {
    if (task.triggerType === 'consolidation') return false
    return !disabledTools.includes(CODEMODE_TOOL_NAME)
  }

  /**
   * The owner's scope. A task whose owner was deleted must not borrow another
   * user's workspace and memory, so it fails instead of running.
   */
  private resolveTaskScope(task: Task): UserScope | null {
    if (task.ownerUserId != null) {
      const ownerScope = resolveUserScope(this.db, task.ownerUserId)
      if (!ownerScope) throw new Error(`Task owner (user ${task.ownerUserId}) no longer exists`)
      return ownerScope
    }
    const bootstrapAdminId = getBootstrapAdminId(this.db)
    return bootstrapAdminId !== null ? resolveUserScope(this.db, bootstrapAdminId) : null
  }

  /**
   * Get the task store
   */
  getStore(): TaskStore {
    return this.store
  }

  /**
   * Ensure the task has a session ID registered in the `sessions` table.
   * If the task already has a sessionId, it's used as-is. Otherwise a new
   * session is created via SessionManager with the correct `type` derived
   * from `task.triggerType` and the provided `parentSessionId`.
   * The resulting sessionId is persisted on the task row.
   */
  private ensureTaskSession(task: Task, parentSessionId?: string | null): string {
    if (task.sessionId) return task.sessionId

    const sessionType = triggerTypeToSessionType(task.triggerType)
    const session = this.options.sessionManager.createSession({
      type: sessionType,
      source: 'system',
      userId: task.ownerUserId != null ? String(task.ownerUserId) : undefined,
      parentSessionId: parentSessionId ?? undefined,
    })
    const sessionId = session.id

    this.store.update(task.id, { sessionId })
    task.sessionId = sessionId
    return sessionId
  }

  /**
   * Start a new task. `parentSessionId`, if provided, links the task's
   * session to the user's interactive session (or another parent session)
   * via `sessions.parent_session_id`.
   */
  async startTask(
    task: Task,
    provider: ProviderConfig,
    overrides?: TaskOverrides,
    parentSessionId?: string | null,
  ): Promise<string> {
    this.validateStatusUpdatesConfig()
    const taskId = task.id

    try {
      const sessionId = this.ensureTaskSession(task, parentSessionId)

      // Pre-resolve once so broken credentials still fail before the task starts.
      const model = this.options.buildModel(provider)
      const initialApiKey = await this.options.getApiKey(provider)

      const thinkingLevel = clampThinkingLevel(
        model,
        task.thinkingLevel ?? this.resolveBackgroundThinkingLevel(),
      ) as SettingsThinkingLevel
      this.store.update(taskId, { effectiveThinkingLevel: thinkingLevel })
      task.effectiveThinkingLevel = thinkingLevel

      const scope = this.resolveTaskScope(task)
      const isConsolidation = task.triggerType === 'consolidation'

      const disabledTools = overrides?.toolsOverride
        ? parseDisabledTools(taskId, overrides.toolsOverride, overrides.toolsOverrideVersion)
        : []
      const codemodeEnabled = this.resolveCodemodeEnabledForTask(task, disabledTools)

      // Determine effective system prompt
      const baseSystemPrompt = overrides?.systemPromptOverride
        ? overrides.systemPromptOverride
        : buildTaskSystemPrompt({
          taskPrompt: task.prompt,
          scope,
          multiUser: isMultiUser(this.db),
          memoryDir: this.options.memoryDir,
          restrictedToMemory: isConsolidation,
          mcpServers: codemodeEnabled ? listMcpServersForPrompt(mcpCallerFor(scope)) : undefined,
        })

      // Inject attached-skills block (before the base prompt) so skill rules are
      // anchored at the top and apply regardless of the rest of the prompt.
      const attachedSkillsBlock = renderAttachedSkillsBlock(overrides?.attachedSkills ?? null)
      const systemPrompt = attachedSkillsBlock
        ? `${attachedSkillsBlock}\n\n${baseSystemPrompt}`
        : baseSystemPrompt

      // Determine effective tools (filter out disabled tools)
      let effectiveTools = isConsolidation
        ? createConsolidationTools({ db: this.db, scope })
        : scope && this.options.createTools
          ? this.options.createTools({ scope, task })
          : (this.options.tools ?? [])
      effectiveTools = effectiveTools.filter(t => !disabledTools.includes(t.name))

      // The codemode tool is bound to the task agent it is created for (it needs
      // that agent's live tools, transcript and after-tool hook), so it is built
      // here rather than added to the shared background tool array. The owner
      // closures read the agent through a holder that is filled right after the
      // agent is constructed.
      const imageHook = createToolResultImageHook(() => model)
      const agentRef: { current: PiAgent } = { current: null as unknown as PiAgent }
      // Writes nested calls to the tool-call log, linked to their codemode call.
      const nestedCallLog = createNestedCallLogObserver(this.db, () => sessionId)

      const agentTools = codemodeEnabled
        ? [
            ...effectiveTools,
            createCodemodeTool({
              owner: {
                getTools: () => agentRef.current.state.tools,
                getMessages: () => agentRef.current.state.messages,
                getModel: () => agentRef.current.state.model as Model<Api>,
                afterToolCall: imageHook,
              },
              advertisedTools: effectiveTools,
              scriptTools: createMcpScriptToolSource(getMcpConnectionManager(), () => mcpCallerFor(scope)),
              observer: {
                onCallStart: info => {
                  // Nested calls get the same treatment as direct calls: the
                  // activity log (with parent link) and the crash-recovery
                  // journal, the latter with the nested tool's own replay policy.
                  nestedCallLog.onCallStart?.(info)
                  this.writeToolJournal(taskId, journal => journal.recordStarted({
                    taskId,
                    sessionId,
                    toolCallId: info.toolCallId,
                    toolName: info.toolName,
                    args: info.args,
                    replay: getToolReplayPolicy(info.toolName, info.args),
                  }))
                },
                onCallEnd: info => {
                  nestedCallLog.onCallEnd?.(info)
                  this.writeToolJournal(taskId, journal => journal.recordEnded({
                    taskId,
                    toolCallId: info.toolCallId,
                    isError: info.isError,
                    result: info.result,
                  }))
                  this.recordNestedCallInMetricsAndLoops(taskId, info)
                },
              },
            }),
          ]
        : effectiveTools

      // Create isolated PiAgent
      const resolveApiKey = async (): Promise<string> => {
        try {
          const fresh = this.options.getProviderById?.(provider.id) ?? provider
          return await this.options.getApiKey(fresh)
        } catch (err) {
          console.error(`[task-runner] Failed to refresh API key for task ${taskId}:`, err)
          return initialApiKey
        }
      }

      const compactor = new ContextCompactor({
        scope: 'task',
        db: this.db,
        getSessionId: () => sessionId,
        resolveApiKey,
        onEvent: info => this.handleCompactionEvent(taskId, sessionId, info),
        onUsage: usage => this.addCompactionUsage(taskId, usage),
        retryPolicy: () => loadRetryPolicy(),
      })

      const agent = createAxiomAgent({
        initialState: {
          systemPrompt,
          model,
          tools: agentTools,
          thinkingLevel,
        },
        provider,
        sessionId,
        afterToolCall: imageHook,
        getApiKey: resolveApiKey,
        compactor,
      })
      agentRef.current = agent

      const abortController = new AbortController()

      const runningTask: RunningTask = {
        taskId,
        sessionId,
        agent,
        compactor,
        abortController,
        stallWatchdog: null,
        lastAssistantRowId: null,
        timeoutTimer: null,
        promptTokens: 0,
        completionTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        estimatedCost: 0,
        toolCallCount: 0,
        toolCallTimers: new Map(),
        toolCallArgs: new Map(),
        toolCallTracker: new ToolCallTracker(),
        codemodeParentsWithNestedCalls: new Set(),
        statusUpdateTimer: null,
        startedAtMs: Date.now(),
      }

      this.runningTasks.set(taskId, runningTask)

      // Set up max duration timeout
      this.scheduleMaxDurationTimeout(runningTask, task)
      // If already past the deadline, scheduleMaxDurationTimeout aborted the
      // task synchronously — bail out before subscribing/running anything.
      if (!this.runningTasks.has(taskId)) {
        return taskId
      }

      // Set up periodic status updates
      this.startStatusUpdateTimer(runningTask, task)

      // Update task as started
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
      this.store.update(taskId, {
        startedAt: now,
        provider: provider.name,
        model: getProviderDefaultModel(provider),
      })

      // Subscribe to agent events for token/tool tracking
      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        this.handleTaskEvent(runningTask, event, sessionId, model)
      })

      // Run the task asynchronously
      this.runTaskAsync(runningTask, unsubscribe, sessionId)

      return taskId
    } catch (err) {
      // Startup failed before `runTaskAsync` could take over error handling
      // (e.g. invalid provider config, missing API key, model build error).
      // Without this, the task row stays stuck at status='running' forever
      // and cannot be killed from the UI (abortTask silently no-ops for
      // tasks not in the runningTasks Map).
      const errorMessage = err instanceof Error ? err.message : String(err)
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
      try {
        this.store.update(taskId, {
          status: 'failed',
          resultStatus: 'failed',
          resultSummary: `Task failed to start: ${errorMessage}`,
          errorMessage,
          completedAt: now,
        })
      } catch (updateErr) {
        console.error(`[task-runner] Failed to mark task ${taskId} as failed after start error:`, updateErr)
      }
      // Clean up any partial state that may have been registered before the throw.
      this.cleanupRunningTask(taskId)
      throw err
    }
  }

  /**
   * Run the task agent asynchronously
   */
  private async runTaskAsync(
    runningTask: RunningTask,
    unsubscribe: () => void,
    _sessionId: string,
  ): Promise<void> {
    const { taskId, agent } = runningTask

    try {
      // Prompt the task agent with the task — the system prompt already contains the full task description
      await this.runWithOverflowRecovery(runningTask, () => agent.prompt('Begin working on the task described in your system prompt. Work autonomously and report your results when done.'))

      if (this.wasFinalizedElsewhere(taskId)) {
        unsubscribe()
        return
      }

      // Task completed successfully
      unsubscribe()
      this.cleanupRunningTask(taskId)

      // Extract result from agent messages
      const resultText = readFinalAnswerText(agent)
      const { status, summary } = parseTaskOutput(resultText)
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

      // Handle "question" status — pause the task instead of completing
      if (status === 'question') {
        // Clear the timeout but keep the agent in memory
        if (runningTask.timeoutTimer) {
          clearTimeout(runningTask.timeoutTimer)
          runningTask.timeoutTimer = null
        }
        this.runningTasks.delete(taskId)

        // Store as paused task
        const pausedTask: PausedTask = {
          taskId,
          agent: runningTask.agent,
          compactor: runningTask.compactor,
          provider: {} as ProviderConfig, // provider info already saved in DB
          pausedAt: Date.now(),
          promptTokens: runningTask.promptTokens,
          completionTokens: runningTask.completionTokens,
          cacheRead: runningTask.cacheRead,
          cacheWrite: runningTask.cacheWrite,
          estimatedCost: runningTask.estimatedCost,
          toolCallCount: runningTask.toolCallCount,
        }
        this.pausedTasks.set(taskId, pausedTask)

        this.store.update(taskId, {
          status: 'paused',
          resultStatus: 'question',
          resultSummary: summary,
          promptTokens: runningTask.promptTokens,
          completionTokens: runningTask.completionTokens,
          cacheRead: runningTask.cacheRead,
          cacheWrite: runningTask.cacheWrite,
          estimatedCost: runningTask.estimatedCost,
          toolCallCount: runningTask.toolCallCount,
        })

        // Notify via injection with question status
        const task = this.store.getById(taskId)!
        const startedAt = taskStartedAtMs(task.startedAt)
        const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
        const injection = formatTaskInjection(task, durationMinutes)
        this.notifyTaskPaused(taskId, injection, summary)
        unsubscribe()
        return
      }

      // Handle "silent" status — record as completed but skip injection/notification
      if (status === 'silent') {
        this.store.update(taskId, {
          status: 'completed',
          resultStatus: 'silent',
          resultSummary: summary || 'Nothing to report.',
          completedAt: now,
          promptTokens: runningTask.promptTokens,
          completionTokens: runningTask.completionTokens,
          cacheRead: runningTask.cacheRead,
          cacheWrite: runningTask.cacheWrite,
          estimatedCost: runningTask.estimatedCost,
          toolCallCount: runningTask.toolCallCount,
        })
        // Emit status change event (for task event bus) but skip injection
        this.emitStatusChange(taskId, 'completed', 'Silent completion — nothing to report')
        return
      }

      const updatedTask = this.store.update(taskId, {
        status: status === 'failed' ? 'failed' : 'completed',
        resultStatus: status,
        resultSummary: summary,
        completedAt: now,
        promptTokens: runningTask.promptTokens,
        completionTokens: runningTask.completionTokens,
        cacheRead: runningTask.cacheRead,
        cacheWrite: runningTask.cacheWrite,
        estimatedCost: runningTask.estimatedCost,
        toolCallCount: runningTask.toolCallCount,
      })

      if (updatedTask) {
        const task = this.store.getById(taskId)!
        const startedAt = taskStartedAtMs(task.startedAt)
        const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
        const injection = formatTaskInjection(task, durationMinutes)
        this.notifyTaskComplete(taskId, injection, task.status, task.resultSummary ?? undefined)
      }
    } catch (err) {
      // Task failed
      unsubscribe()
      this.cleanupRunningTask(taskId)

      const errorMessage = err instanceof Error ? err.message : String(err)
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

      const updatedTask = this.store.update(taskId, {
        status: 'failed',
        resultStatus: 'failed',
        resultSummary: `Task failed with error: ${errorMessage}`,
        errorMessage,
        completedAt: now,
        promptTokens: runningTask.promptTokens,
        completionTokens: runningTask.completionTokens,
        cacheRead: runningTask.cacheRead,
        cacheWrite: runningTask.cacheWrite,
        estimatedCost: runningTask.estimatedCost,
        toolCallCount: runningTask.toolCallCount,
      })

      if (updatedTask) {
        const task = this.store.getById(taskId)!
        const startedAt = taskStartedAtMs(task.startedAt)
        const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
        const injection = formatTaskInjection(task, durationMinutes)
        this.notifyTaskComplete(taskId, injection, "failed", errorMessage)
      }
    }
  }

  /**
   * Handle events from a task agent (token tracking, tool call logging)
   */
  private handleTaskEvent(
    runningTask: RunningTask,
    event: AgentEvent,
    sessionId: string,
    model: Model<Api>,
  ): void {
    runningTask.stallWatchdog?.recordActivity()
    switch (event.type) {
      case 'message_update': {
        // Emit text deltas to task event bus
        const assistantEvent = event.assistantMessageEvent
        if (assistantEvent.type === 'text_delta') {
          this.options.taskEventBus?.emitTaskEvent({
            type: 'text_delta',
            taskId: runningTask.taskId,
            timestamp: new Date().toISOString(),
            text: assistantEvent.delta,
          })
        }
        break
      }

      case 'message_end': {
        const msg = event.message as Message
        if ('role' in msg && msg.role === 'assistant') {
          const assistantMsg = msg as AssistantMessage
          const cost = estimateCost(
            model,
            assistantMsg.usage.input,
            assistantMsg.usage.output,
            assistantMsg.usage.cacheRead,
            assistantMsg.usage.cacheWrite,
          )
          const finalCost = assistantMsg.usage.cost.total > 0
            ? assistantMsg.usage.cost.total
            : cost

          runningTask.promptTokens += assistantMsg.usage.input
          runningTask.completionTokens += assistantMsg.usage.output
          runningTask.cacheRead += assistantMsg.usage.cacheRead
          runningTask.cacheWrite += assistantMsg.usage.cacheWrite
          runningTask.estimatedCost += finalCost

          this.persistLiveMetrics(runningTask)

          // Log to token_usage table with task's session_id
          logTokenUsage(this.db, {
            provider: assistantMsg.provider,
            model: assistantMsg.model,
            promptTokens: assistantMsg.usage.input,
            completionTokens: assistantMsg.usage.output,
            cacheRead: assistantMsg.usage.cacheRead,
            cacheWrite: assistantMsg.usage.cacheWrite,
            estimatedCost: finalCost,
            sessionId,
          })

          // Persist assistant text and thinking to chat_messages for the task viewer
          const textParts = assistantMsg.content
            .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
            .map(c => c.text)
          const thinkingParts = assistantMsg.content
            .filter((c): c is { type: 'thinking'; thinking: string } => c.type === 'thinking')
            .map(c => c.thinking)

          runningTask.lastAssistantRowId = null
          if (textParts.length > 0 || thinkingParts.length > 0) {
            const content = textParts.join('\n')
            const metadata = JSON.stringify({
              type: 'assistant_message',
              thinking: thinkingParts.length > 0 ? thinkingParts.join('\n') : undefined,
              provider: assistantMsg.provider,
              model: assistantMsg.model,
            })
            try {
              const inserted = this.db.prepare(
                `INSERT INTO chat_messages (session_id, user_id, role, content, metadata)
                 SELECT ?, ?, ?, ?, ? WHERE ${SESSION_OWNER_NOT_DELETED}`
              ).run(sessionId, null, 'assistant', content, metadata, sessionId)
              if (inserted.changes > 0) runningTask.lastAssistantRowId = Number(inserted.lastInsertRowid)
            } catch {
              // Ignore persistence errors — non-critical
            }
          }
        }
        break
      }

      case 'tool_execution_update': {
        // The codemode tool streams a snapshot of all nested calls after every
        // nested start/end; forward it so the task event viewer can show
        // live progress while the script runs.
        if (event.toolName === CODEMODE_TOOL_NAME) {
          const calls = (event.partialResult?.details as { calls?: unknown } | undefined)?.calls
          if (Array.isArray(calls)) {
            this.options.taskEventBus?.emitTaskEvent({
              type: 'codemode_progress',
              taskId: runningTask.taskId,
              timestamp: new Date().toISOString(),
              toolCallId: event.toolCallId,
              nestedCalls: calls as CodemodeNestedCallSnapshot[],
            })
          }
        }
        break
      }

      case 'tool_execution_start': {
        runningTask.stallWatchdog?.toolCallStarted(event.toolCallId)
        runningTask.toolCallTimers.set(event.toolCallId, Date.now())
        runningTask.toolCallArgs.set(event.toolCallId, event.args)
        this.writeToolJournal(runningTask.taskId, journal => journal.recordStarted({
          taskId: runningTask.taskId,
          sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          replay: getToolReplayPolicy(event.toolName, event.args),
        }))

        // Emit to task event bus
        this.options.taskEventBus?.emitTaskEvent({
          type: 'tool_call_start',
          taskId: runningTask.taskId,
          timestamp: new Date().toISOString(),
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          toolArgs: event.args,
        })
        break
      }

      case 'tool_execution_end': {
        runningTask.stallWatchdog?.toolCallEnded(event.toolCallId)
        const startTime = runningTask.toolCallTimers.get(event.toolCallId) ?? Date.now()
        const durationMs = Date.now() - startTime
        const args = runningTask.toolCallArgs.get(event.toolCallId) ?? {}
        runningTask.toolCallTimers.delete(event.toolCallId)
        runningTask.toolCallArgs.delete(event.toolCallId)

        runningTask.toolCallCount++

        this.persistLiveMetrics(runningTask)

        const toolResult = omitToolResultStructuredContent(redactToolResultImages(event.result))
        const outputStr = JSON.stringify(toolResult ?? {})
        const isError = isFailedToolResult(event.isError, toolResult)
        this.writeToolJournal(runningTask.taskId, journal => journal.recordEnded({
          taskId: runningTask.taskId,
          toolCallId: event.toolCallId,
          isError,
          result: toolResult,
        }))

        // Track for loop detection. A codemode parent is skipped when its nested
        // calls are already recorded: its output embeds wall time and per-call
        // durations, so it can never match a repeat, and it would only break the
        // consecutive-failure window systematic detection checks.
        if (event.toolName !== CODEMODE_TOOL_NAME
          || !runningTask.codemodeParentsWithNestedCalls.delete(event.toolCallId)) {
          runningTask.toolCallTracker.record(event.toolName, args, outputStr, isError)
        }

        // Check for loops
        this.checkForLoops(runningTask)

        // Emit to task event bus
        this.options.taskEventBus?.emitTaskEvent({
          type: 'tool_call_end',
          taskId: runningTask.taskId,
          timestamp: new Date().toISOString(),
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          toolResult,
          toolIsError: isError,
          durationMs,
        })

        // Log to tool_calls table with task's session_id
        logToolCall(this.db, {
          sessionId,
          toolName: event.toolName,
          input: JSON.stringify(args),
          output: outputStr,
          durationMs,
          status: isError ? 'error' : 'success',
          toolCallId: event.toolCallId,
        })
        break
      }
    }
  }

  /**
   * Run the agent and, when the provider rejected the context as too large,
   * compact and continue exactly once. A second overflow fails the task with
   * a message that says so instead of the raw provider error.
   */
  private async runWithOverflowRecovery(runningTask: RunningTask, run: () => Promise<void>): Promise<void> {
    const { agent, compactor, taskId } = runningTask
    await this.runWithProviderRetry(runningTask, run)
    const failed = lastAssistantMessage(agent.state.messages)
    if (!failed || this.wasFinalizedElsewhere(taskId) || !compactor.isRecoverableOverflow(failed)) return

    const compacted = await compactor.recoverFromOverflow(runningTask.abortController.signal)
    if (this.wasFinalizedElsewhere(taskId)) return
    if (!compacted) {
      throwIfProviderOverflow(agent.state.model, failed, 'compaction could not reduce it')
      return
    }
    await this.runWithProviderRetry(runningTask, () => agent.continue())
    const retried = lastAssistantMessage(agent.state.messages)
    if (retried && !this.wasFinalizedElsewhere(taskId) && compactor.isRecoverableOverflow(retried)) {
      throwIfProviderOverflow(agent.state.model, retried, 'compacting once did not help')
    }
  }

  /**
   * Run the agent and, when a transient provider failure ends the run, repeat
   * the failed model call from the existing transcript. Finished tool calls and
   * their results stay in it, so they are not executed again. The budget covers
   * consecutive failures: a model response in between resets it, because a task
   * can make hundreds of calls.
   */
  private async runWithProviderRetry(runningTask: RunningTask, run: () => Promise<void>): Promise<void> {
    const { agent, taskId, abortController: { signal } } = runningTask
    const policy = loadRetryPolicy()
    let lastResponse = lastAssistantMessage(agent.state.messages)
    let attempt = 0
    let runNext = run

    while (!signal.aborted) {
      const error = await this.runAttempt(runningTask, runNext)
      if (error === null || signal.aborted) return

      const { messages } = agent.state
      const continuable = withoutFailedAssistantTail(messages)
      const response = continuable && lastAssistantMessage(continuable)
      if (response !== lastResponse) {
        lastResponse = response
        attempt = 0
      }

      // More than the failed message missing means a tool call may have run
      // without its result being recorded; repeating the request could run it again.
      const canContinue = continuable !== null && continuable.length === messages.length - 1
      if (!canContinue || !policy.enabled || attempt >= policy.maxRetries) {
        throw new Error(`Final turn failed: ${error}`)
      }

      attempt++
      const retry = { attempt, maxRetries: policy.maxRetries, delayMs: retryDelayMs(policy, attempt), error }
      console.warn(`[task-runner] Retryable provider error in task ${taskId}: ${error} `
        + `(retry ${attempt}/${policy.maxRetries} in ${retry.delayMs}ms)`)
      agent.state.messages = continuable
      this.discardLastAssistantRow(runningTask)
      this.emitStatusChange(taskId, 'running', formatRetryScheduledContent(retry))

      if (!await sleepUnlessAborted(retry.delayMs, signal)) return
      runNext = () => agent.continue()
    }
  }

  /** Returns the error when a transient provider failure ended the run, otherwise null. */
  private async runAttempt(runningTask: RunningTask, run: () => Promise<void>): Promise<string | null> {
    const { agent, compactor, taskId, abortController } = runningTask
    let stallError: string | null = null
    const watchdog = startStallWatchdog({
      thresholds: loadStallThresholds(),
      isAborted: () => stallError !== null || abortController.signal.aborted,
      onStall: stall => console.warn(`[task-runner] Provider slow: ${stall.durationMs}ms idle (task ${taskId})`),
      onStallEnd: () => {},
      onAbort: (error) => {
        stallError = error
        agent.abort()
      },
    })
    runningTask.stallWatchdog = watchdog
    try {
      await run()
    } finally {
      watchdog.stop()
      runningTask.stallWatchdog = null
    }

    const last = agent.state.messages.at(-1)
    if (last?.role !== 'assistant') return stallError
    if (last.stopReason === 'aborted') return stallError
    if (last.stopReason !== 'error' || compactor.isRecoverableOverflow(last)) return null
    if (stallError) return stallError
    return last.errorMessage && isRetryableTurnError(last.errorMessage) ? last.errorMessage : null
  }

  /** The retried response replaces the partial one, in the task history as well. */
  private discardLastAssistantRow(runningTask: RunningTask): void {
    if (runningTask.lastAssistantRowId === null) return
    try {
      this.db.prepare('DELETE FROM chat_messages WHERE id = ?').run(runningTask.lastAssistantRowId)
    } catch (err) {
      console.error(`[task-runner] Failed to discard the partial response of task ${runningTask.taskId}:`, err)
    }
    runningTask.lastAssistantRowId = null
  }

  /**
   * Mirror compaction progress into the task viewer: live via the event bus,
   * and as a persisted row so the divider survives a reload. The repeated
   * `running` keepalives only matter to the stall watchdog.
   */
  private handleCompactionEvent(taskId: string, sessionId: string, info: ContextCompactionInfo): void {
    this.runningTasks.get(taskId)?.stallWatchdog?.recordActivity()
    if (info.status === 'running' && this.announcedCompactions.has(info.compactionId)) return
    this.announcedCompactions.add(info.compactionId)
    if (info.status !== 'running') this.announcedCompactions.delete(info.compactionId)

    const persisted = saveContextCompactionNotice(this.db, { sessionId, userId: null, info })
    this.options.taskEventBus?.emitTaskEvent({
      type: 'compaction',
      taskId,
      timestamp: info.occurredAt,
      compaction: persisted,
      statusMessage: formatContextCompactionContent(info),
    })
  }

  /** The summary call is part of the task's cost, like any other LLM call it makes. */
  private addCompactionUsage(taskId: string, usage: CompactionUsage): void {
    const runningTask = this.runningTasks.get(taskId)
    if (!runningTask) return
    runningTask.promptTokens += usage.promptTokens
    runningTask.completionTokens += usage.completionTokens
    runningTask.cacheRead += usage.cacheRead
    runningTask.cacheWrite += usage.cacheWrite
    runningTask.estimatedCost += usage.estimatedCost
    this.persistLiveMetrics(runningTask)
  }

  /**
   * Check for loops after each tool call
   */
  private checkForLoops(runningTask: RunningTask): void {
    const config = this.options.loopDetection
    if (!config?.enabled) return
    // A task finalized mid-script (loop detected on a nested codemode call) still
    // receives the aborted parent's tool_execution_end; re-checking its unchanged
    // history would fail and notify the task a second time.
    if (this.runningTasks.get(runningTask.taskId) !== runningTask) return

    const method = resolveDetectionMethod(config, runningTask.toolCallCount)
    if (method === 'none') return

    if (method === 'systematic') {
      const result = runningTask.toolCallTracker.checkSystematicLoop(config.maxConsecutiveFailures)
      if (result.loopDetected) {
        this.handleLoopDetected(runningTask, result)
      }
    } else if (method === 'smart') {
      // Smart detection runs every M tool calls
      const checkInterval = config.smartCheckInterval ?? 5
      if (runningTask.toolCallCount % checkInterval === 0) {
        this.runSmartDetection(runningTask).catch(err => {
          console.error(`[task-runner] Smart loop detection error for task ${runningTask.taskId}:`, err)
        })
      }
    }
  }

  /**
   * Run LLM-based smart loop detection
   */
  private async runSmartDetection(runningTask: RunningTask): Promise<void> {
    const config = this.options.loopDetection
    if (!config?.smartProvider || !this.options.getProviderById) return

    const { providerId, modelId } = parseProviderModelId(config.smartProvider)
    if (!providerId) return

    const resolvedProvider = this.options.getProviderById(providerId)
    if (!resolvedProvider || !isProviderModelUsable(resolvedProvider, modelId)) return

    // Apply specific model override if provided
    const provider = modelId ? { ...resolvedProvider, enabledModels: [modelId] } : resolvedProvider

    try {
      const model = this.options.buildModel(provider)
      const apiKey = await this.options.getApiKey(provider)
      const prompt = buildSmartDetectionPrompt(runningTask.toolCallTracker.getHistory())

      // Create a lightweight agent for the detection call
      const detectionAgent = createAxiomAgent({
        initialState: {
          systemPrompt: 'You are a loop detection assistant. Analyze tool call patterns and determine if an agent is making progress or stuck.',
          model,
          tools: [],
          thinkingLevel: this.resolveBackgroundThinkingLevel(),
        },
        provider,
        getApiKey: () => apiKey,
      })

      // Track token usage from detection — register a child session of the task
      const taskRow = this.store.getById(runningTask.taskId)
      const taskSessionId = taskRow?.sessionId ?? null
      const runningTaskOwner = taskRow?.ownerUserId ?? null
      const sessionId = this.options.sessionManager.createSession({
        type: 'loop_detection',
        source: 'system',
        userId: runningTaskOwner != null ? String(runningTaskOwner) : undefined,
        parentSessionId: taskSessionId ?? undefined,
      }).id
      detectionAgent.subscribe((event: AgentEvent) => {
        if (event.type === 'message_end') {
          const msg = event.message as Message
          if ('role' in msg && msg.role === 'assistant') {
            const assistantMsg = msg as AssistantMessage
            const cost = estimateCost(
              model,
              assistantMsg.usage.input,
              assistantMsg.usage.output,
              assistantMsg.usage.cacheRead,
              assistantMsg.usage.cacheWrite,
            )
            const finalCost = assistantMsg.usage.cost.total > 0
              ? assistantMsg.usage.cost.total
              : cost

            logTokenUsage(this.db, {
              provider: assistantMsg.provider,
              model: assistantMsg.model,
              promptTokens: assistantMsg.usage.input,
              completionTokens: assistantMsg.usage.output,
              cacheRead: assistantMsg.usage.cacheRead,
              cacheWrite: assistantMsg.usage.cacheWrite,
              estimatedCost: finalCost,
              sessionId,
            })
          }
        }
      })

      await detectionAgent.prompt(prompt)

      // Extract response
      const messages = detectionAgent.state.messages
      const lastMsg = [...messages].reverse().find(
        (m) => 'role' in m && m.role === 'assistant'
      ) as AssistantMessage | undefined

      let responseText = ''
      if (lastMsg && 'content' in lastMsg && Array.isArray(lastMsg.content)) {
        responseText = lastMsg.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { type: string; text?: string }) => c.text ?? '')
          .join('')
      }

      const result = parseSmartDetectionResponse(responseText)
      if (result.loopDetected) {
        this.handleLoopDetected(runningTask, result)
      }
    } catch (err) {
      console.error(`[task-runner] Smart detection failed for task ${runningTask.taskId}:`, err)
    }
  }

  /**
   * Handle a detected loop — fail the task and notify
   */
  private handleLoopDetected(runningTask: RunningTask, result: LoopDetectionResult): void {
    const { taskId } = runningTask
    const reason = `Loop detected (${result.method}): ${result.details}`

    this.stopAgent(runningTask)
    this.cleanupRunningTask(taskId)

    const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
    this.store.update(taskId, {
      status: 'failed',
      resultStatus: 'failed',
      resultSummary: reason,
      errorMessage: reason,
      completedAt: now,
      promptTokens: runningTask.promptTokens,
      completionTokens: runningTask.completionTokens,
      cacheRead: runningTask.cacheRead,
      cacheWrite: runningTask.cacheWrite,
      estimatedCost: runningTask.estimatedCost,
      toolCallCount: runningTask.toolCallCount,
    })

    const task = this.store.getById(taskId)
    if (task) {
      const startedAt = taskStartedAtMs(task.startedAt)
      const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
      const injection = `<task_injection task_id="${task.id}" task_name="${task.name}" status="failed" trigger="${task.triggerType}" duration_minutes="${durationMinutes}" tokens_used="${task.promptTokens + task.completionTokens}">
${reason}
Hint: Use /kill_task ${task.id} if the task needs to be cleaned up.
</task_injection>`
      this.notifyTaskComplete(taskId, injection, "failed", reason)
    }
  }

  private validateStatusUpdatesConfig(): void {
    const statusUpdates = this.options.statusUpdates
    if (!statusUpdates?.enabled) return
    if (
      !Number.isInteger(statusUpdates.intervalMinutes)
      || statusUpdates.intervalMinutes < 1
      || statusUpdates.intervalMinutes > MAX_STATUS_UPDATE_INTERVAL_MINUTES
    ) {
      throw new Error(`tasks.statusUpdates.intervalMinutes must be an integer 1-${MAX_STATUS_UPDATE_INTERVAL_MINUTES}`)
    }
  }

  /**
   * Start the periodic status-update timer for a (running or resumed) task,
   * if the feature is enabled and a callback is registered. Invalid intervals
   * fail fast so misconfiguration cannot overflow into a hot timer loop.
   */
  private startStatusUpdateTimer(runningTask: RunningTask, task: Task): void {
    this.validateStatusUpdatesConfig()
    const statusUpdates = this.options.statusUpdates
    if (!statusUpdates?.enabled) return
    if (!this.options.onStatusUpdate) return

    runningTask.statusUpdateTimer = setInterval(() => {
      this.emitStatusUpdate(runningTask, task)
    }, statusUpdates.intervalMinutes * 60 * 1000)
  }

  /**
   * Emit a periodic status update for a running task
   */
  private emitStatusUpdate(runningTask: RunningTask, task: Task): void {
    if (!this.options.onStatusUpdate) return
    if (!this.runningTasks.has(runningTask.taskId)) return

    const runtimeMinutes = Math.round((Date.now() - runningTask.startedAtMs) / 60000)
    const totalTokens = runningTask.promptTokens + runningTask.completionTokens

    const statusMessage = formatPeriodicStatusUpdate(
      task.id,
      task.name,
      runtimeMinutes,
      runningTask.toolCallCount,
      totalTokens,
    )

    this.options.onStatusUpdate(task.id, statusMessage, {
      taskName: task.name,
      runtimeMinutes,
      toolCallCount: runningTask.toolCallCount,
      totalTokens,
    })
  }

  /**
   * Emit a status change event to the task event bus
   */
  private emitStatusChange(taskId: string, status: string, message?: string): void {
    this.options.taskEventBus?.emitTaskEvent({
      type: 'status_change',
      taskId,
      timestamp: new Date().toISOString(),
      status,
      statusMessage: message,
    })
  }

  /**
   * Notify completion/failure and emit status change
   */
  private notifyTaskComplete(taskId: string, injection: string, status: string, message?: string): void {
    this.emitStatusChange(taskId, status, message)
    this.options.onTaskComplete(taskId, injection)
  }

  /**
   * Notify task paused and emit status change
   */
  private notifyTaskPaused(taskId: string, injection: string, message?: string): void {
    this.emitStatusChange(taskId, 'paused', message)
    this.options.onTaskPaused?.(taskId, injection)
  }

  /**
   * Abort a running task.
   *
   * Also handles "zombie" tasks — rows where `status='running'` in the DB
   * but no matching entry exists in `this.runningTasks` (e.g. the task
   * failed during `startTask` setup before `runTaskAsync` took over, or
   * the process restarted without recovering the task). Without this, the
   * UI kill button would silently no-op on those rows.
   */
  abortTask(taskId: string, reason: string = 'Aborted by user'): void {
    const runningTask = this.runningTasks.get(taskId)
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

    if (!runningTask) {
      // Zombie task: no in-memory state to tear down, but we still need to
      // clear the DB row so the UI reflects the kill and the row no longer
      // counts as running.
      const existing = this.store.getById(taskId)
      if (!existing || existing.status !== 'running') {
        // Nothing to do — already finalized, paused (handled separately),
        // or not present at all.
        return
      }

      this.store.update(taskId, {
        status: 'failed',
        resultStatus: 'failed',
        resultSummary: reason,
        errorMessage: reason,
        completedAt: now,
      })

      const task = this.store.getById(taskId)
      if (task) {
        const startedAt = taskStartedAtMs(task.startedAt)
        const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
        const injection = formatTaskInjection(task, durationMinutes)
        this.notifyTaskComplete(taskId, injection, 'failed', reason)
      }
      return
    }

    this.stopAgent(runningTask)
    this.cleanupRunningTask(taskId)

    this.store.update(taskId, {
      status: 'failed',
      resultStatus: 'failed',
      resultSummary: reason,
      errorMessage: reason,
      completedAt: now,
      promptTokens: runningTask.promptTokens,
      completionTokens: runningTask.completionTokens,
      cacheRead: runningTask.cacheRead,
      cacheWrite: runningTask.cacheWrite,
      estimatedCost: runningTask.estimatedCost,
      toolCallCount: runningTask.toolCallCount,
    })

    const task = this.store.getById(taskId)
    if (task) {
      const startedAt = taskStartedAtMs(task.startedAt)
      const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
      const injection = formatTaskInjection(task, durationMinutes)
      this.notifyTaskComplete(taskId, injection, "failed", reason)
    }
  }

  /**
   * Check if a task is currently running
   */
  isRunning(taskId: string): boolean {
    return this.runningTasks.has(taskId)
  }

  /**
   * Get all running task IDs
   */
  getRunningTaskIds(): string[] {
    return Array.from(this.runningTasks.keys())
  }

  /**
   * Schedule the max-duration timeout for a running task.
   *
   * The deadline is anchored on `task.startedAt` (the original wall-clock
   * start), NOT on the in-memory `startedAtMs`. This way the limit also
   * survives pause/resume cycles: if a task pauses on a question and is
   * resumed later, the remaining budget is computed against the original
   * start, not refreshed from zero.
   *
   * If the deadline has already passed (e.g. a task is resumed long after
   * `maxDurationMinutes` would have fired), the task is aborted synchronously
   * and no timer is registered.
   */
  private scheduleMaxDurationTimeout(
    runningTask: RunningTask,
    task: { id: string; maxDurationMinutes: number | null; startedAt: string | null },
  ): void {
    if (runningTask.timeoutTimer) {
      clearTimeout(runningTask.timeoutTimer)
      runningTask.timeoutTimer = null
    }

    // Per-task limit takes precedence; fall back to the runner-wide default
    // so internal callers (heartbeat, consolidation, cronjobs) that never set
    // maxDurationMinutes still get a watchdog and cannot hang forever.
    const maxMinutes = (task.maxDurationMinutes && task.maxDurationMinutes > 0)
      ? task.maxDurationMinutes
      : (this.options.defaultMaxDurationMinutes && this.options.defaultMaxDurationMinutes > 0
          ? this.options.defaultMaxDurationMinutes
          : 0)
    if (maxMinutes <= 0) return

    const startedAtMs = parseTaskTimestampMs(task.startedAt) ?? runningTask.startedAtMs
    const deadline = startedAtMs + maxMinutes * 60 * 1000
    const remaining = deadline - Date.now()

    if (remaining <= 0) {
      // Already past the deadline (e.g. resumed long after the limit).
      this.abortTask(runningTask.taskId, 'Max duration exceeded')
      return
    }

    runningTask.timeoutTimer = setTimeout(() => {
      this.abortTask(runningTask.taskId, 'Max duration exceeded')
    }, remaining)
  }

  /**
   * Nested calls made inside a codemode script count towards the task's live
   * tool-call metrics and the loop-detection history, exactly like direct
   * calls, so a script that keeps failing the same tool is detected.
   */
  private recordNestedCallInMetricsAndLoops(taskId: string, info: CodemodeNestedCallEnd): void {
    const runningTask = this.runningTasks.get(taskId)
    if (!runningTask) return

    runningTask.toolCallCount++
    this.persistLiveMetrics(runningTask)

    runningTask.codemodeParentsWithNestedCalls.add(info.parentToolCallId)
    const toolResult = omitToolResultStructuredContent(redactToolResultImages(info.result))
    runningTask.toolCallTracker.record(info.toolName, info.args, JSON.stringify(toolResult ?? {}), info.isError)
    this.checkForLoops(runningTask)
  }

  private writeToolJournal(taskId: string, write: (journal: TaskToolJournal) => void): void {
    try {
      write(this.journal)
    } catch (err) {
      console.warn(`[task-runner] tool journal write failed for ${taskId}:`, err)
    }
  }

  private pruneToolJournal(): number {
    try {
      return this.journal.pruneFinishedTasks()
    } catch (err) {
      console.warn('[task-runner] tool journal prune failed:', err)
      return 0
    }
  }

  private persistLiveMetrics(runningTask: RunningTask): void {
    try {
      this.store.update(runningTask.taskId, {
        promptTokens: runningTask.promptTokens,
        completionTokens: runningTask.completionTokens,
        cacheRead: runningTask.cacheRead,
        cacheWrite: runningTask.cacheWrite,
        estimatedCost: runningTask.estimatedCost,
        toolCallCount: runningTask.toolCallCount,
      })
    } catch (err) {
      console.warn(`[task-runner] live metrics update failed for ${runningTask.taskId}:`, err)
    }
  }

  /**
   * `abortTask()` and `dispose()` drop the task from `runningTasks` and record
   * the outcome themselves; the agent run settles afterwards and must not
   * overwrite that outcome with an empty "completed" result.
   */
  private wasFinalizedElsewhere(taskId: string): boolean {
    return !this.runningTasks.has(taskId)
  }

  /** The agent only knows its current run; the controller also ends a retry backoff or compaction between runs. */
  private stopAgent(runningTask: RunningTask): void {
    runningTask.abortController.abort()
    runningTask.agent.abort()
  }

  /**
   * Clean up a running task's resources
   */
  private cleanupRunningTask(taskId: string): void {
    const runningTask = this.runningTasks.get(taskId)
    if (!runningTask) return

    if (runningTask.timeoutTimer) {
      clearTimeout(runningTask.timeoutTimer)
    }
    if (runningTask.statusUpdateTimer) {
      clearInterval(runningTask.statusUpdateTimer)
    }
    this.runningTasks.delete(taskId)
    releaseProviderSession(runningTask.sessionId)
  }

  /**
   * Check if a task is currently paused
   */
  isPaused(taskId: string): boolean {
    return this.pausedTasks.has(taskId)
  }

  /**
   * Get all paused task IDs
   */
  getPausedTaskIds(): string[] {
    return Array.from(this.pausedTasks.keys())
  }

  /**
   * Resume a paused task by sending a follow-up message
   */
  async resumeTask(taskId: string, message: string): Promise<boolean> {
    const pausedTask = this.pausedTasks.get(taskId)
    if (!pausedTask) return false
    this.validateStatusUpdatesConfig()

    // Remove from paused map
    this.pausedTasks.delete(taskId)

    // Update status back to running
    this.store.update(taskId, {
      status: 'running',
    })

    const { agent } = pausedTask
    const sessionId = this.store.getById(taskId)?.sessionId
    if (!sessionId) {
      console.error(`[task-runner] Cannot resume task ${taskId}: no sessionId on task`)
      return false
    }
    const model = {} as Model<Api> // model info is in the agent already

    // Create a new RunningTask entry
    const task = this.store.getById(taskId)!
    const runningTask: RunningTask = {
      taskId,
      sessionId,
      agent,
      compactor: pausedTask.compactor,
      abortController: new AbortController(),
      stallWatchdog: null,
      lastAssistantRowId: null,
      timeoutTimer: null,
      promptTokens: pausedTask.promptTokens,
      completionTokens: pausedTask.completionTokens,
      cacheRead: pausedTask.cacheRead,
      cacheWrite: pausedTask.cacheWrite,
      estimatedCost: pausedTask.estimatedCost,
      toolCallCount: pausedTask.toolCallCount,
      toolCallTimers: new Map(),
      toolCallArgs: new Map(),
      toolCallTracker: new ToolCallTracker(),
      codemodeParentsWithNestedCalls: new Set(),
      statusUpdateTimer: null,
      startedAtMs: taskStartedAtMs(task.startedAt),
    }

    // Set up periodic status updates for resumed task
    this.startStatusUpdateTimer(runningTask, task)

    this.runningTasks.set(taskId, runningTask)

    // Re-arm the max-duration timeout against the original startedAt so
    // resumed tasks cannot run past their original budget. If the deadline
    // has already passed, this aborts synchronously and the task is no longer
    // in the runningTasks map.
    this.scheduleMaxDurationTimeout(runningTask, task)
    if (!this.runningTasks.has(taskId)) {
      return true
    }

    // Subscribe to events for the resumed task
    const unsubscribe = agent.subscribe((event: AgentEvent) => {
      this.handleTaskEvent(runningTask, event, sessionId, model)
    })

    // Send the follow-up message to the agent, which resumes execution
    this.runResumedTaskAsync(runningTask, unsubscribe, sessionId, message)

    return true
  }

  /**
   * Run a resumed task asynchronously (after receiving a follow-up)
   */
  private async runResumedTaskAsync(
    runningTask: RunningTask,
    unsubscribe: () => void,
    sessionId: string,
    message: string,
  ): Promise<void> {
    const { taskId, agent } = runningTask

    try {
      // Send the follow-up via prompt (which adds a user message and continues the agentic loop)
      await runningTask.compactor.compactBeforePrompt(
        estimateMessageTokens({ role: 'user', content: message, timestamp: Date.now() }),
        runningTask.abortController.signal,
      )
      await this.runWithOverflowRecovery(runningTask, () => agent.prompt(message))

      if (this.wasFinalizedElsewhere(taskId)) {
        unsubscribe()
        return
      }

      // Task completed after resume
      unsubscribe()
      this.cleanupRunningTask(taskId)

      const resultText = readFinalAnswerText(agent)
      const { status, summary } = parseTaskOutput(resultText)
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

      // Handle nested question (task pauses again)
      if (status === 'question') {
        if (runningTask.timeoutTimer) {
          clearTimeout(runningTask.timeoutTimer)
          runningTask.timeoutTimer = null
        }
        this.runningTasks.delete(taskId)

        const pausedTask: PausedTask = {
          taskId,
          agent: runningTask.agent,
          compactor: runningTask.compactor,
          provider: {} as ProviderConfig,
          pausedAt: Date.now(),
          promptTokens: runningTask.promptTokens,
          completionTokens: runningTask.completionTokens,
          cacheRead: runningTask.cacheRead,
          cacheWrite: runningTask.cacheWrite,
          estimatedCost: runningTask.estimatedCost,
          toolCallCount: runningTask.toolCallCount,
        }
        this.pausedTasks.set(taskId, pausedTask)

        this.store.update(taskId, {
          status: 'paused',
          resultStatus: 'question',
          resultSummary: summary,
          promptTokens: runningTask.promptTokens,
          completionTokens: runningTask.completionTokens,
          cacheRead: runningTask.cacheRead,
          cacheWrite: runningTask.cacheWrite,
          estimatedCost: runningTask.estimatedCost,
          toolCallCount: runningTask.toolCallCount,
        })

        const task = this.store.getById(taskId)!
        const startedAt = taskStartedAtMs(task.startedAt)
        const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
        const injection = formatTaskInjection(task, durationMinutes)
        this.notifyTaskPaused(taskId, injection, summary)
        return
      }

      // Handle "silent" status — record as completed but skip injection/notification
      if (status === 'silent') {
        this.store.update(taskId, {
          status: 'completed',
          resultStatus: 'silent',
          resultSummary: summary || 'Nothing to report.',
          completedAt: now,
          promptTokens: runningTask.promptTokens,
          completionTokens: runningTask.completionTokens,
          cacheRead: runningTask.cacheRead,
          cacheWrite: runningTask.cacheWrite,
          estimatedCost: runningTask.estimatedCost,
          toolCallCount: runningTask.toolCallCount,
        })
        this.emitStatusChange(taskId, 'completed', 'Silent completion — nothing to report')
        return
      }

      this.store.update(taskId, {
        status: status === 'failed' ? 'failed' : 'completed',
        resultStatus: status,
        resultSummary: summary,
        completedAt: now,
        promptTokens: runningTask.promptTokens,
        completionTokens: runningTask.completionTokens,
        cacheRead: runningTask.cacheRead,
        cacheWrite: runningTask.cacheWrite,
        estimatedCost: runningTask.estimatedCost,
        toolCallCount: runningTask.toolCallCount,
      })

      const task = this.store.getById(taskId)!
      const startedAt = taskStartedAtMs(task.startedAt)
      const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
      const injection = formatTaskInjection(task, durationMinutes)
      this.notifyTaskComplete(taskId, injection, task.status, task.resultSummary ?? undefined)
    } catch (err) {
      unsubscribe()
      this.cleanupRunningTask(taskId)

      const errorMessage = err instanceof Error ? err.message : String(err)
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

      this.store.update(taskId, {
        status: 'failed',
        resultStatus: 'failed',
        resultSummary: `Task failed with error: ${errorMessage}`,
        errorMessage,
        completedAt: now,
        promptTokens: runningTask.promptTokens,
        completionTokens: runningTask.completionTokens,
        cacheRead: runningTask.cacheRead,
        cacheWrite: runningTask.cacheWrite,
        estimatedCost: runningTask.estimatedCost,
        toolCallCount: runningTask.toolCallCount,
      })

      const task = this.store.getById(taskId)!
      const startedAt = taskStartedAtMs(task.startedAt)
      const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
      const injection = formatTaskInjection(task, durationMinutes)
      this.notifyTaskComplete(taskId, injection, "failed", errorMessage)
    }
  }

  /**
   * Clean up paused tasks that have exceeded their time budget.
   *
   * Two independent limits apply, whichever is reached first:
   *  1. `MAX_PAUSE_DURATION_MS` (24h) — hard cap on how long a task may sit
   *     paused waiting for a user response, regardless of `maxDurationMinutes`.
   *  2. `task.maxDurationMinutes` measured from `task.startedAt` — a paused
   *     task must not silently outlive its configured max duration. Without
   *     this check a task with `maxDurationMinutes=60` could remain paused
   *     for up to 24h, and on resume run on with no remaining budget.
   */
  cleanupStalePausedTasks(): number {
    let cleanedCount = 0
    const now = Date.now()

    for (const [taskId, pausedTask] of this.pausedTasks) {
      const task = this.store.getById(taskId)
      const pausedTooLong = now - pausedTask.pausedAt >= MAX_PAUSE_DURATION_MS

      // Same fallback as scheduleMaxDurationTimeout: per-task limit, or the
      // runner-wide default if the task has none.
      const effectiveMaxMinutes = (task?.maxDurationMinutes && task.maxDurationMinutes > 0)
        ? task.maxDurationMinutes
        : (this.options.defaultMaxDurationMinutes && this.options.defaultMaxDurationMinutes > 0
            ? this.options.defaultMaxDurationMinutes
            : 0)

      let maxDurationExceeded = false
      const startedAtMs = parseTaskTimestampMs(task?.startedAt)
      if (effectiveMaxMinutes > 0 && startedAtMs !== null) {
        const deadline = startedAtMs + effectiveMaxMinutes * 60 * 1000
        maxDurationExceeded = now >= deadline
      }

      if (!pausedTooLong && !maxDurationExceeded) continue

      const reason = maxDurationExceeded
        ? 'Max duration exceeded'
        : 'timeout — no response received'

      // Free the agent from memory
      pausedTask.agent.abort()
      this.pausedTasks.delete(taskId)

      // Mark as failed in DB
      const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 19)
      this.store.update(taskId, {
        status: 'failed',
        resultStatus: 'failed',
        resultSummary: reason,
        errorMessage: reason,
        completedAt: nowStr,
        promptTokens: pausedTask.promptTokens,
        completionTokens: pausedTask.completionTokens,
        cacheRead: pausedTask.cacheRead,
        cacheWrite: pausedTask.cacheWrite,
        estimatedCost: pausedTask.estimatedCost,
        toolCallCount: pausedTask.toolCallCount,
      })

      // Notify via injection
      const updated = this.store.getById(taskId)
      if (updated) {
        const startedAt = taskStartedAtMs(updated.startedAt)
        const durationMinutes = Math.round((Date.now() - startedAt) / 60000)
        const injection = formatTaskInjection(updated, durationMinutes)
        this.notifyTaskComplete(taskId, injection, 'failed', reason)
      }

      cleanedCount++
    }

    return cleanedCount
  }

  /**
   * Recover tasks after server restart.
   * - `running` tasks: re-start with original prompt + progress summary
   * - `paused` tasks: mark as failed with "server restart" reason
   */
  async recoverTasks(
    getProvider: (name: string) => ProviderConfig | null,
    defaultProvider: ProviderConfig,
  ): Promise<{ resumed: number; failed: number }> {
    let resumed = 0
    let failed = 0

    // Handle paused tasks — mark as failed
    const pausedTasks = this.store.list({ status: 'paused' })
    for (const task of pausedTasks) {
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
      this.store.update(task.id, {
        status: 'failed',
        resultStatus: 'failed',
        resultSummary: 'server restart — please re-ask your question',
        errorMessage: 'server restart',
        completedAt: now,
      })
      failed++
    }

    const runningTasks = this.store.list({ status: 'running' })
    for (const task of runningTasks) {
      const provider = (task.provider ? getProvider(task.provider) : null) ?? defaultProvider

      const resumedTask = this.store.create({
        name: `${task.name} (resumed)`,
        prompt: `${task.prompt}${this.buildRecoveryNote(task)}`,
        triggerType: task.triggerType,
        triggerSourceId: task.triggerSourceId ?? undefined,
        provider: task.provider ?? undefined,
        model: task.model ?? undefined,
        isDefaultModel: task.isDefaultModel ?? undefined,
        thinkingLevel: task.thinkingLevel,
        maxDurationMinutes: task.maxDurationMinutes ?? undefined,
        sessionId: task.sessionId ?? undefined,
        ownerUserId: task.ownerUserId ?? undefined,
      })

      // Mark the old task as failed
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
      this.store.update(task.id, {
        status: 'failed',
        resultStatus: 'failed',
        resultSummary: `server restart — task being resumed as ${resumedTask.id}`,
        errorMessage: 'server restart',
        completedAt: now,
      })

      try {
        await this.startTask(resumedTask, provider)
        resumed++
      } catch {
        // If we can't start the resumed task, mark it as failed too
        this.store.update(resumedTask.id, {
          status: 'failed',
          resultStatus: 'failed',
          resultSummary: 'Failed to resume after server restart',
          errorMessage: 'Failed to resume after server restart',
          completedAt: now,
        })
        failed++
      }
    }

    this.pruneToolJournal()

    return { resumed, failed }
  }

  private buildRecoveryNote(task: Task): string {
    const journalEntries = this.journal.listForTask(task.id)
    if (journalEntries.length > 0) {
      return `\n\n${formatJournalRecoveryContext(journalEntries)}`
    }
    return this.buildLegacyRecoveryNote(task)
  }

  /** Fallback for tasks without journal entries, e.g. ones that crashed before the journal existed. */
  private buildLegacyRecoveryNote(task: Task): string {
    const toolCalls = this.db.prepare(
      'SELECT tool_name, output FROM tool_calls WHERE session_id = ? ORDER BY timestamp ASC'
    ).all(task.sessionId ?? '') as { tool_name: string; output: string }[]

    let progressSummary = ''
    if (toolCalls.length > 0) {
      const toolSummaries = toolCalls.slice(-10).map(tc => {
        const outputPreview = tc.output?.slice(0, 200) ?? ''
        return `- ${tc.tool_name}: ${outputPreview}`
      })
      progressSummary = `\n\nProgress from previous run (${toolCalls.length} tool calls made):\n${toolSummaries.join('\n')}`
    }

    return `${progressSummary}\n\nNote: This task was interrupted by a server restart. Continue from where you left off.`
  }

  /**
   * Dispose all running and paused tasks, stop cleanup timer
   */
  dispose(): void {
    // Stop cleanup timer
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }

    // Abort running tasks
    for (const [, runningTask] of this.runningTasks) {
      this.stopAgent(runningTask)
      if (runningTask.timeoutTimer) {
        clearTimeout(runningTask.timeoutTimer)
      }
      if (runningTask.statusUpdateTimer) {
        clearInterval(runningTask.statusUpdateTimer)
      }
      releaseProviderSession(runningTask.sessionId)
    }
    this.runningTasks.clear()

    // Free paused tasks
    for (const [, pausedTask] of this.pausedTasks) {
      pausedTask.agent.abort()
    }
    this.pausedTasks.clear()
  }
}
