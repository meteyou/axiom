import {
  CODEMODE_TOOL_NAME,
  AgentCore,
  type UserToolsContext,
  AgentHeartbeatService,
  buildModel,
  createScopedTools,
  getBootstrapAdminId,
  getMcpConnectionManager,
  getWorkspaceDir,
  MCP_GLOBAL_OWNER,
  McpConnectionManager,
  setMcpConnectionManager,
  useMcpUserCredentialStores,
  migrateLegacyUserProfiles,
  migrateLegacyVoiceSettings,
  resolveUserPaths,
  resolveUserScope,
  createSendFileTool,
  createTaskRuntime,
  deliverTaskNotification,
  deliverTaskStatusUpdate,
  resolveDeliveryChannel,
  resolveTaskNotificationSessionId,
  ensureConfigStructure,
  ensureConfigTemplates,
  ensureMemoryStructure,
  getActiveModelId,
  getActiveProvider,
  getApiKeyForProvider,
  getFallbackModelId,
  getFallbackProvider,
  initDatabase,
  injectSecretsIntoEnv,
  isRadiusCatalogStale,
  isRadiusProviderType,
  loadConfig,
  loadProvidersDecrypted,
  logToolCall,
  parseProviderModelId,
  getProviderDefaultModel,
  isProviderModelUsable,
  ProviderManager,
  refreshRadiusCatalog,
  saveContextCompactionNotice,
  SessionManager,
  createEmailApprovalService,
  registerEmailApprovalNotifier,
  TaskEventBus,
  TurnRunner,
} from '@axiom/core'
import type {
  BuiltinToolsConfig,
  Database,
  LoopDetectionConfig,
  ProviderConfig,
  TaskRuntimeBoundary,
  ScopedToolsDeps,
  TaskRuntimeTaskBoundary,
  TelegramDeliveryMode,
  TurnChannel,
  UserScope,
} from '@axiom/core'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { randomUUID } from 'node:crypto'
import { createTelegramBot } from '@axiom/telegram'
import type { TelegramBot, TelegramChatEvent } from '@axiom/telegram'
import { ChatEventBus } from '../chat-event-bus.js'
import { ChatActionRegistry } from '../chat-actions.js'
import { registerEmailApprovalChatChannel } from '../email-approval-chat.js'
import { registerTurnRetryChatChannel } from '../turn-retry-chat.js'
import type { TurnRetryChatChannel } from '../turn-retry-chat.js'
import { triggerFactExtraction } from '../fact-extraction-trigger.js'
import { HealthMonitorService } from '../health-monitor.js'
import { MemoryConsolidationScheduler } from '../memory-consolidation-scheduler.js'
import { QuotaMonitorService } from '../quota-monitor.js'
import { RuntimeMetrics } from '../runtime-metrics.js'
import { UploadCleanupService } from '../upload-cleanup.js'

interface PendingTaskInjectionMeta {
  taskId: string
  userId: number
  /**
   * The interactive session id that will receive the streamed injection
   * response AND the persisted `task_result` chat_messages row. Pre-resolved
   * by `AgentCore.resolveInjectionSessionId` and forced into the injection
   * stream via `injectTaskResult(..., forcedSessionId)` so both the caller's
   * persistence path and the streamed chunks agree on the same session
   * without relying on FIFO ordering.
   */
  sessionId: string
  /**
   * Unique per-injection correlation token. Used as the map key so
   * multiple concurrent task completions targeting the same user's
   * cached session (which share a `sessionId`) do not collide. The same
   * token is threaded through `injectTaskResult(..., injectionId)` and
   * tagged onto every emitted chunk as `chunk.injectionId`.
   */
  injectionId: string
  /** Resolved before injecting so the response is formatted for, and sent to, the same channel. */
  deliveryChannel: TurnChannel
}

interface TaskSettings {
  defaultProvider: string
  maxDurationMinutes: number
  telegramDelivery: string
  loopDetection: {
    enabled: boolean
    method: string
    maxConsecutiveFailures: number
    smartProvider: string
    smartCheckInterval: number
  }
  statusUpdates: {
    enabled: boolean
    intervalMinutes: number
  }
}

interface RuntimeSettings {
  sessionTimeoutMinutes: number
  taskSettings: TaskSettings
  builtinToolsConfig: BuiltinToolsConfig | undefined
}

export interface RuntimeComposition {
  db: Database
  runtimeMetrics: RuntimeMetrics
  healthMonitorService: HealthMonitorService
  quotaMonitorService: QuotaMonitorService
  consolidationScheduler: MemoryConsolidationScheduler
  agentHeartbeatService: AgentHeartbeatService
  uploadCleanupService: UploadCleanupService
  taskEventBus: TaskEventBus
  chatEventBus: ChatEventBus
  chatActions: ChatActionRegistry
  /** Shared turn lifecycle owner; every chat channel dispatches into it. */
  turnRunner: TurnRunner
  getAgentCore: () => AgentCore | null
  getTaskRuntime: () => TaskRuntimeBoundary
  /**
   * Resolve a provider by id or case-insensitive name. Exposed so HTTP
   * handlers (e.g. the tasks restart endpoint) can look up providers the
   * user selected in the UI without duplicating the provider registry.
   */
  resolveProvider: (nameOrId: string) => ProviderConfig | null
  /**
   * Current task default provider — same source of truth as the task
   * runner and cronjob scheduler.
   */
  getTaskDefaultProvider: () => ProviderConfig | null
  /**
   * Names of the tools the task runner gives to background task agents.
   * Exposed so the cronjob UI can render the current tool list dynamically
   * instead of hardcoding a stale copy.
   */
  getBackgroundTaskToolNames: () => string[]
  getTelegramBot: () => TelegramBot | null
  onTelegramSettingsChanged: () => void
  onActiveProviderChanged: () => void
  setWebSocketChatPresenceChecker: (checker: { hasActiveWebSocket: (userId: number) => boolean } | null) => void
  stopBackgroundServices: () => Promise<void>
}

export interface RuntimeCompositionOptions {
  logger?: Pick<typeof console, 'log' | 'warn' | 'error'>
}

export function loadRuntimeSettings(): RuntimeSettings {
  let sessionTimeoutMinutes = 30
  const taskSettings: TaskSettings = {
    defaultProvider: '',
    maxDurationMinutes: 60,
    telegramDelivery: 'auto',
    loopDetection: {
      enabled: true,
      method: 'systematic',
      maxConsecutiveFailures: 3,
      smartProvider: '',
      smartCheckInterval: 5,
    },
    statusUpdates: {
      enabled: false,
      intervalMinutes: 10,
    },
  }

  let builtinToolsConfig: BuiltinToolsConfig | undefined

  try {
    const settings = loadConfig<{
      sessionTimeoutMinutes?: number
      tasks?: Partial<TaskSettings>
      builtinTools?: BuiltinToolsConfig
      braveSearchApiKey?: string
      searxngUrl?: string
      tavilyApiKey?: string
    }>('settings.json')

    if (settings.sessionTimeoutMinutes && settings.sessionTimeoutMinutes > 0) {
      sessionTimeoutMinutes = settings.sessionTimeoutMinutes
    }

    if (settings.tasks) {
      const tasksConfig = settings.tasks as Partial<TaskSettings> & { statusUpdateIntervalMinutes?: number }
      taskSettings.defaultProvider = tasksConfig.defaultProvider ?? taskSettings.defaultProvider
      taskSettings.maxDurationMinutes = tasksConfig.maxDurationMinutes ?? taskSettings.maxDurationMinutes
      taskSettings.telegramDelivery = tasksConfig.telegramDelivery ?? taskSettings.telegramDelivery

      // New sub-object wins; legacy flat `statusUpdateIntervalMinutes` is
      // migrated into the interval only (enabled stays false so upgrades
      // stay silent until the operator opts in).
      if (tasksConfig.statusUpdates) {
        const legacyInterval = typeof tasksConfig.statusUpdateIntervalMinutes === 'number' && tasksConfig.statusUpdateIntervalMinutes > 0
          ? tasksConfig.statusUpdateIntervalMinutes
          : undefined
        taskSettings.statusUpdates = {
          ...taskSettings.statusUpdates,
          ...(legacyInterval !== undefined && tasksConfig.statusUpdates.intervalMinutes === undefined
            ? { intervalMinutes: legacyInterval }
            : {}),
          ...tasksConfig.statusUpdates,
        }
      } else if (typeof tasksConfig.statusUpdateIntervalMinutes === 'number' && tasksConfig.statusUpdateIntervalMinutes > 0) {
        taskSettings.statusUpdates.intervalMinutes = tasksConfig.statusUpdateIntervalMinutes
      }

      if (tasksConfig.loopDetection) {
        taskSettings.loopDetection = {
          ...taskSettings.loopDetection,
          ...tasksConfig.loopDetection,
        }
      }
    }

    builtinToolsConfig = settings.builtinTools

    // Migrate legacy top-level keys into builtinTools.webSearch
    if (settings.braveSearchApiKey && !builtinToolsConfig?.webSearch?.braveSearchApiKey) {
      builtinToolsConfig = builtinToolsConfig ?? {}
      builtinToolsConfig.webSearch = {
        ...builtinToolsConfig.webSearch,
        braveSearchApiKey: settings.braveSearchApiKey,
      }
    }

    if (settings.searxngUrl && !builtinToolsConfig?.webSearch?.searxngUrl) {
      builtinToolsConfig = builtinToolsConfig ?? {}
      builtinToolsConfig.webSearch = {
        ...builtinToolsConfig.webSearch,
        searxngUrl: settings.searxngUrl,
      }
    }

    if (settings.tavilyApiKey && !builtinToolsConfig?.webSearch?.tavilyApiKey) {
      builtinToolsConfig = builtinToolsConfig ?? {}
      builtinToolsConfig.webSearch = {
        ...builtinToolsConfig.webSearch,
        tavilyApiKey: settings.tavilyApiKey,
      }
    }
  } catch {
    // use default values
  }

  return {
    sessionTimeoutMinutes,
    taskSettings,
    builtinToolsConfig,
  }
}

function escapeHtmlForTelegram(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function normalizeReminderText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/^⏰\s*/u, '')
    .replace(/^(reminder|erinnerung)\s*:\s*/u, '')
    .replace(/[.!?]+$/u, '')
    .replace(/\s+/g, ' ')
}

function areReminderFieldsDistinct(name: string, message: string): boolean {
  const normalizedName = normalizeReminderText(name)
  const normalizedMessage = normalizeReminderText(message)

  if (!normalizedName || !normalizedMessage) return normalizedName !== normalizedMessage
  if (normalizedName === normalizedMessage) return false
  if (normalizedMessage.includes(normalizedName) || normalizedName.includes(normalizedMessage)) return false

  return true
}

function formatReminderPlainText(name: string, message: string): string {
  if (!areReminderFieldsDistinct(name, message)) {
    return `⏰ ${message.trim() || name.trim()}`
  }
  return `⏰ ${name.trim()}\n\n${message.trim()}`
}

function formatReminderTelegramHtml(name: string, message: string): string {
  if (!areReminderFieldsDistinct(name, message)) {
    const singleLine = message.trim() || name.trim()
    return `⏰ ${escapeHtmlForTelegram(singleLine)}`
  }

  return `⏰ <b>${escapeHtmlForTelegram(name)}</b>\n\n${escapeHtmlForTelegram(message)}`
}

function parseNumericUserId(userId: string): number | null {
  const trimmed = userId.trim()
  if (!/^\d+$/.test(trimmed)) return null

  const numericUserId = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(numericUserId) ? numericUserId : null
}

/**
 * Resolve the provider (and its model, pinned as the sole `enabledModels`
 * entry) that background tasks run on when no explicit provider/model is given
 * at task creation.
 *
 * An explicitly configured task provider is only honored when it can actually
 * run a model. Providers may be created without selecting a model upfront, so a
 * configured provider with no enabled models would start tasks with an empty
 * model; in that case we fall back to the active provider/model selection.
 */
export function resolveTaskDefaultProvider(deps: {
  taskDefaultProvider: string
  resolveProvider: (providerId: string) => ProviderConfig | null
  getActiveProvider: () => ProviderConfig | null
  getActiveModelId: () => string | null
  onFallback?: (reason: string) => void
}): ProviderConfig | null {
  const { taskDefaultProvider, resolveProvider, getActiveProvider, getActiveModelId, onFallback } = deps

  if (taskDefaultProvider) {
    const { providerId, modelId } = parseProviderModelId(taskDefaultProvider)
    const resolved = providerId ? resolveProvider(providerId) : null
    const pinnedModel = resolved ? modelId ?? getProviderDefaultModel(resolved) : ''
    if (resolved && pinnedModel && isProviderModelUsable(resolved, pinnedModel)) {
      return modelId ? { ...resolved, enabledModels: [modelId] } : resolved
    }

    onFallback?.(
      !resolved
        ? `provider "${providerId || taskDefaultProvider}" could not be resolved`
        : !pinnedModel
          ? `provider "${resolved.name}" has no enabled models`
          : `provider "${resolved.name}" or model "${pinnedModel}" is disabled`,
    )
  }

  // "Active provider (default)": follow the live chat selection for both
  // provider and model so tasks pick the user's active model instead of the
  // provider's first enabled model.
  const active = getActiveProvider()
  if (!active) return null
  const activeModelId = getActiveModelId()
  return activeModelId ? { ...active, enabledModels: [activeModelId] } : active
}

/**
 * Radius models exist only in the fetched gateway catalog, so a configured
 * Radius provider needs a warm (or at least non-stale) catalog before the
 * first request. The fetch is authenticated with the provider's credential so
 * org-private (BYOK) models survive the refresh; the catalog file is shared by
 * all Radius providers, so the first one's credential is used. Runs in the
 * background; a failure is logged and leaves the persisted copy in place.
 */
function warmRadiusCatalog(logger: Pick<Console, 'warn'>): void {
  const radiusProvider = loadProvidersDecrypted().providers.find(p => isRadiusProviderType(p.providerType))
  if (!radiusProvider || !isRadiusCatalogStale()) return
  void (async () => {
    const key = await getApiKeyForProvider(radiusProvider)
    await refreshRadiusCatalog({ apiKey: key && key !== 'no-key' ? key : undefined })
  })().catch((err: unknown) => {
    logger.warn(`[axiom] Radius catalog refresh failed: ${(err as Error).message}`)
  })
}

export async function createRuntimeComposition(options: RuntimeCompositionOptions = {}): Promise<RuntimeComposition> {
  const logger = options.logger ?? console

  logger.log('[axiom] Initializing database...')
  const db = initDatabase()

  logger.log('[axiom] Ensuring config templates...')
  ensureConfigTemplates()

  logger.log('[axiom] Ensuring memory structure...')
  ensureMemoryStructure()
  ensureConfigStructure()
  const movedProfiles = migrateLegacyUserProfiles(db)
  if (movedProfiles.length > 0) {
    logger.log(`[axiom] Moved legacy profiles into personal folders: ${movedProfiles.join(', ')}`)
  }
  migrateLegacyVoiceSettings(logger)

  useMcpUserCredentialStores(db)
  setMcpConnectionManager(new McpConnectionManager({
    logger: console,
    resolveWorkspace: owner => {
      if (owner === MCP_GLOBAL_OWNER) return getWorkspaceDir()
      const scope = resolveUserScope(db, owner)
      if (!scope) throw new Error(`MCP credential owner "${owner}" is not a user`)
      return scope.paths.workspace
    },
  }))
  const mcpConnections = getMcpConnectionManager()
  mcpConnections.warmUp()

  logger.log('[axiom] Injecting global secrets into environment...')
  injectSecretsIntoEnv()

  warmRadiusCatalog(logger)

  const runtimeMetrics = new RuntimeMetrics()
  const { sessionTimeoutMinutes, taskSettings } = loadRuntimeSettings()

  function getCurrentTaskSettings(): TaskSettings {
    return loadRuntimeSettings().taskSettings
  }

  function resolveProvider(nameOrId: string): ProviderConfig | null {
    try {
      const file = loadProvidersDecrypted()
      return file.providers.find(
        p => p.id === nameOrId || p.name.toLowerCase() === nameOrId.toLowerCase(),
      ) ?? null
    } catch {
      return null
    }
  }

  function getTaskDefaultProvider(): ProviderConfig | null {
    const taskDefaultProvider = getCurrentTaskSettings().defaultProvider
    return resolveTaskDefaultProvider({
      taskDefaultProvider,
      resolveProvider,
      getActiveProvider,
      getActiveModelId,
      onFallback: (reason) => {
        logger.warn(
          `[axiom] Task default provider "${taskDefaultProvider}" is not usable (${reason}); falling back to the active provider`,
        )
      },
    })
  }

  const chatEventBus = new ChatEventBus()
  const taskEventBus = new TaskEventBus()

  const chatActions = new ChatActionRegistry({
    publishToClients: ({ type, message }) => {
      chatEventBus.broadcast({ type, userId: message.ownerUserId, source: 'web', chatAction: message })
    },
  })

  const unregisterEmailApprovalChat = registerEmailApprovalChatChannel({
    chatActions,
    approval: createEmailApprovalService({ db }),
  })

  // Shared SessionManager dedicated to background producers (tasks,
  // heartbeat, consolidation, scheduled jobs, reminders). It only uses
  // `createSession()` to register UUID-based session rows; the per-user
  // interactive session lifecycle is owned by AgentCore's own SessionManager.
  const backgroundSessions = new SessionManager({ db })

  let wsChatPresenceChecker: ((userId: number) => boolean) | null = null

  function telegramDeliveryMode(): TelegramDeliveryMode {
    return (taskSettings.telegramDelivery as TelegramDeliveryMode) ?? 'auto'
  }

  function hasActiveWebSocket(userId: number): boolean {
    return wsChatPresenceChecker?.(userId) ?? false
  }

  function resolveUserDeliveryChannel(userId: number): TurnChannel {
    return resolveDeliveryChannel({
      userId,
      telegramDeliveryMode: telegramDeliveryMode(),
      hasActiveWebSocket,
      isTelegramLinked: uid => telegramBot?.getTelegramChatIdForUser(uid) != null,
    })
  }

  let agentCore: AgentCore | null = null
  let providerManager: ProviderManager | null = null
  let telegramBot: TelegramBot | null = null
  let unregisterTelegramEmailApproval: (() => void) | null = null

  // One runner for the whole process: web sockets and Telegram attach to the
  // same turns, so a turn started in one channel streams into the other and a
  // manual retry cannot race a second, channel-local runner.
  let retryChatChannel: TurnRetryChatChannel | null = null
  const turnRunner = new TurnRunner({
    db,
    getAgent: () => agentCore,
    onTurnStart: () => runtimeMetrics.startRequest(),
    onTurnEnd: () => runtimeMetrics.endRequest(),
    onTurnFailed: failure => retryChatChannel?.attachRetryAction(failure),
    onCompactedTurnEnd: turn => triggerFactExtraction({
      db,
      userId: turn.agentUserId,
      sessionId: turn.sessionId,
      trigger: 'compaction',
    }),
  })
  retryChatChannel = registerTurnRetryChatChannel({ chatActions, db, runner: turnRunner })

  // Pending task injections keyed by a per-injection UUID. The key is
  // minted here, passed into AgentCore.injectTaskResult as the
  // `injectionId`, and tagged onto every emitted chunk
  // (`chunk.injectionId`) so the handler can correlate chunks with
  // metadata.
  //
  // We MUST key by a per-call token — not by session id — because
  // multiple concurrent task completions for the same user resolve to
  // the same cached interactive session id, and a shared key would
  // collide: the second handleTaskNotification would overwrite the
  // first's metadata before either had streamed.
  const pendingInjections = new Map<string, PendingTaskInjectionMeta>()

  // Reuse one session row per scheduled-reminder id instead of creating a
  // fresh session on every fire. Keeps `sessions` growth O(number of
  // reminders) instead of O(fires). The cache is per-process; after a
  // restart a new session row is created for the reminder's first post-
  // restart fire.
  const reminderSessionByCronjobId = new Map<string, string>()
  function resolveReminderSessionId(cronjobId: string): string {
    const existing = reminderSessionByCronjobId.get(cronjobId)
    if (existing) return existing
    const newId = backgroundSessions.createSession({
      type: 'task',
      source: 'system',
    }).id
    reminderSessionByCronjobId.set(cronjobId, newId)
    return newId
  }
  function evictReminderSession(cronjobId: string): void {
    reminderSessionByCronjobId.delete(cronjobId)
  }

  /**
   * Strictly parse a numeric user id. `Number.parseInt` is too lax
   * (`parseInt('3abc', 10) === 3`) and would silently route task results
   * to the wrong user when `session_user` is a non-numeric username or a
   * malformed string that happens to start with digits. Reject anything
   * that isn't a pure integer literal.
   */
  function parseStrictUserId(value: string | number | null | undefined): number | null {
    if (value == null) return null
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) ? value : null
    }
    const trimmed = value.trim()
    if (!/^-?\d+$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) ? parsed : null
  }

  /**
   * Resolve the target user for a task result notification by walking the
   * task's session lineage back to the triggering interactive session.
   * Returns null when the task has no interactive parent (cronjob,
   * heartbeat, consolidation) — callers fall back to a default user.
   *
   * User-id precedence when both columns are populated:
   *   1. `session_user` (the canonical identity written by
   *      `SessionManager.getOrCreateSession`, always matches the runtime
   *      userId; for numeric web/telegram users this is `String(n)`).
   *   2. `user_id` (only populated for sessions recovered by the legacy
   *      migration — derived from child-table user_id columns).
   *
   * `session_user` is preferred because it reflects the caller's identity
   * at session creation time; `user_id` is a best-effort backfill.
   */
  function resolveTargetUserIdForTask(taskSessionId: string | null | undefined): number | null {
    if (!taskSessionId) return null
    // Walk up parent_session_id chain until we find a row whose own
    // parent_session_id is NULL. The top-most session is the triggering
    // interactive session.
    let currentId: string | null = taskSessionId
    let safety = 10
    while (currentId && safety-- > 0) {
      const row = db.prepare(
        'SELECT parent_session_id, user_id, session_user FROM sessions WHERE id = ?'
      ).get(currentId) as {
        parent_session_id: string | null
        user_id: number | null
        session_user: string | null
      } | undefined
      if (!row) return null
      if (!row.parent_session_id) {
        // Prefer session_user (canonical identity) over user_id (backfill).
        // Use a strict integer match — `parseInt('3abc', 10) === 3` would
        // otherwise silently route results to the wrong user.
        const parsedSessionUser = parseStrictUserId(row.session_user)
        if (parsedSessionUser !== null) return parsedSessionUser
        const parsedUserId = parseStrictUserId(row.user_id)
        if (parsedUserId !== null) return parsedUserId
        return null
      }
      currentId = row.parent_session_id
    }
    return null
  }

  function handleTaskNotification(taskId: string, injection: string, taskRuntime: TaskRuntimeTaskBoundary): void {
    const task = taskRuntime.getById(taskId)
    if (!task) return

    const startMs = task.startedAt ? new Date(task.startedAt.replace(' ', 'T') + 'Z').getTime() : Date.now()
    const endMs = task.completedAt ? new Date(task.completedAt.replace(' ', 'T') + 'Z').getTime() : Date.now()
    const durationMinutes = Math.round((endMs - startMs) / 60000)

    // Tasks are delivered to their owner. Legacy rows without one fall back to
    // the session lineage; an unresolvable lineage is logged, never rerouted.
    const resolvedUserId = task.ownerUserId ?? resolveTargetUserIdForTask(task.sessionId)
    if (resolvedUserId == null && task.sessionId) {
      logger.warn(
        `[axiom] Task ${task.id}: could not resolve target user from session lineage (sessionId=${task.sessionId}); dropping notification`,
      )
    }
    if (resolvedUserId == null) {
      logger.error(`[axiom] Task ${task.id} has no resolvable owner; notification dropped`)
      return
    }
    const userId = resolvedUserId

    // Lineage session (parent interactive, or the task's own session as a
    // last resort). May be null for legacy tasks without sessionId — the
    // helper now returns null instead of throwing so a bad legacy row
    // cannot corrupt task-completion state via the onTaskComplete callback
    // chain.
    const lineageSessionId = resolveTaskNotificationSessionId(db, task)

    // Pre-resolve the single session id that both the persisted `task_result`
    // row AND the streamed injection response will use. This guarantees
    // both writes land in the same session (no split between the old
    // lineage parent and a newly minted interactive session).
    //
    // Correlation between streamed chunks and the pending metadata uses
    // a separate per-injection UUID — NOT the session id — because
    // multiple concurrent task completions for the same user share the
    // same cached session id and would otherwise collide in the map.
    let injectionSessionId: string | null = null
    if (agentCore) {
      injectionSessionId = agentCore.resolveInjectionSessionId(String(userId), lineageSessionId)
      const injectionId = randomUUID()
      const deliveryChannel = resolveUserDeliveryChannel(userId)
      pendingInjections.set(injectionId, {
        taskId: task.id,
        userId,
        sessionId: injectionSessionId,
        injectionId,
        deliveryChannel,
      })
      const forcedSessionId = injectionSessionId
      agentCore.injectTaskResult(injection, String(userId), forcedSessionId, injectionId, deliveryChannel).catch(err => {
        logger.error(`[axiom] Failed to inject task result for ${taskId}:`, err)
        pendingInjections.delete(injectionId)
      })
    }

    // Prefer the pre-resolved injection session for persistence so the
    // task-result row and the streamed response share a session. Fall back
    // to the lineage session when no agent core is available (background
    // delivery path). `targetSessionId` may still be undefined — in that
    // case `persistTaskResultMessage` logs and skips rather than throwing.
    const targetSessionId = injectionSessionId ?? lineageSessionId ?? undefined

    deliverTaskNotification({
      db,
      userId,
      task,
      durationMinutes,
      targetSessionId,
      telegramDeliveryMode: telegramDeliveryMode(),
      hasActiveWebSocket,
      broadcastEvent: (event) => {
        chatEventBus.broadcast({
          type: event.type,
          userId: event.userId,
          source: 'task',
          taskId: event.taskId,
          taskName: event.taskName,
          taskSummary: event.taskSummary,
          taskDurationMinutes: event.taskDurationMinutes,
          taskTokensUsed: event.taskTokensUsed,
          taskTriggerType: event.taskTriggerType,
        })
      },
    }).catch(err => {
      logger.error(`[axiom] Failed to deliver task notification for ${taskId}:`, err)
    })
  }

  /**
   * Periodic progress signal while a background task is still running.
   * Mirrors `handleTaskNotification` but intentionally routes through a
   * non-LLM delivery path: persist to chat_messages (so history shows it),
   * broadcast on chatEventBus (so live web clients render a progress
   * line), and optionally send via Telegram respecting the user's
   * `telegramDelivery` setting. No `agentCore.injectTaskResult` call —
   * status updates are ephemeral heartbeats, not new chat turns the
   * parent agent should respond to.
   */
  function handleStatusUpdateNotification(
    taskId: string,
    _statusMessage: string,
    details: {
      taskName: string
      runtimeMinutes: number
      toolCallCount: number
      totalTokens: number
    },
    taskRuntime: TaskRuntimeTaskBoundary,
  ): void {
    const task = taskRuntime.getById(taskId)
    if (!task) return

    const resolvedUserId = task.ownerUserId ?? resolveTargetUserIdForTask(task.sessionId)
    if (resolvedUserId == null) {
      logger.error(`[axiom] Task ${task.id} has no resolvable owner; status update dropped`)
      return
    }
    const userId = resolvedUserId

    const lineageSessionId = resolveTaskNotificationSessionId(db, task)
    // Prefer the user's currently-cached interactive session (via
    // `AgentCore.resolveInjectionSessionId`) so the heartbeat lands in the
    // chat the user is actually looking at. Fall back to the lineage
    // parent when there is no cached session AND no injection resolver
    // — `deliverTaskStatusUpdate` skips the persist step (with a warn)
    // if `targetSessionId` is still undefined.
    const injectionSessionId = agentCore
      ? agentCore.resolveInjectionSessionId(String(userId), lineageSessionId)
      : null
    const targetSessionId = injectionSessionId ?? lineageSessionId ?? undefined

    const telegramChatId = telegramBot ? telegramBot.getTelegramChatIdForUser(userId) : null
    const sendTelegram = telegramBot && telegramChatId
      ? (html: string) => telegramBot!.sendTaskNotification(telegramChatId, html)
      : undefined

    deliverTaskStatusUpdate({
      db,
      userId,
      task,
      details,
      targetSessionId,
      telegramDeliveryMode: telegramDeliveryMode(),
      hasActiveWebSocket,
      sendTelegram,
      broadcastEvent: (event) => {
        chatEventBus.broadcast({
          type: event.type,
          userId: event.userId,
          source: 'task',
          sessionId: targetSessionId,
          taskId: event.taskId,
          taskName: event.taskName,
          taskTriggerType: event.taskTriggerType,
          taskStatusContent: event.content,
          taskStatusRuntimeMinutes: event.details.runtimeMinutes,
          taskStatusToolCallCount: event.details.toolCallCount,
          taskStatusTokensUsed: event.details.totalTokens,
        })
      },
    }).catch(err => {
      logger.error(`[axiom] Failed to deliver task status update for ${taskId}:`, err)
    })
  }

  const quotaMonitorService = new QuotaMonitorService()

  const taskRuntime = createTaskRuntime({
    db,
    runner: {
      buildModel,
      getApiKey: getApiKeyForProvider,
      sessionManager: backgroundSessions,
      createTools: ({ scope }) => createScopedTools(scope, taskScopedToolsDeps),
      onTaskComplete: (taskId: string, injection: string) => {
        handleTaskNotification(taskId, injection, taskRuntime.tasks)
      },
      onTaskPaused: (taskId: string, injection: string) => {
        handleTaskNotification(taskId, injection, taskRuntime.tasks)
      },
      onStatusUpdate: (taskId: string, statusMessage: string, details) => {
        handleStatusUpdateNotification(taskId, statusMessage, details, taskRuntime.tasks)
      },
      loopDetection: taskSettings.loopDetection.enabled
        ? {
            enabled: true,
            method: taskSettings.loopDetection.method as LoopDetectionConfig['method'],
            maxConsecutiveFailures: taskSettings.loopDetection.maxConsecutiveFailures,
            smartProvider: taskSettings.loopDetection.smartProvider || undefined,
            smartCheckInterval: taskSettings.loopDetection.smartCheckInterval,
          }
        : undefined,
      statusUpdates: taskSettings.statusUpdates,
      getProviderById: (id: string) => resolveProvider(id),
      taskEventBus,
      // Watchdog fallback for tasks that never set maxDurationMinutes
      // (heartbeat, consolidation, cronjobs, scheduled tasks). Without
      // this a hung LLM call would leave the row at status='running'
      // forever. Per-task limits still take precedence when set.
      defaultMaxDurationMinutes: taskSettings.maxDurationMinutes,
    },
    scheduler: {
      getDefaultProvider: getTaskDefaultProvider,
      resolveProvider,
      onInjection: (scheduledTask) => {
        const userId = scheduledTask.ownerUserId
        if (userId === null) {
          logger.error(`[axiom] Reminder "${scheduledTask.name}" has no owner; not delivered`)
          return
        }
        const deliveryResults: string[] = []

        // Reuse one `sessions` row per scheduled reminder (keyed by cronjob
        // id) so `sessions` growth is bounded by the number of reminders
        // rather than the number of fires. A reminder firing hourly would
        // otherwise add 8760 session rows per year; with the cache each fire
        // appends a new `tool_calls` row under the same session.
        const reminderSessionId = resolveReminderSessionId(scheduledTask.id)

        // Persist into the user's interactive session so the reminder card
        // survives a page reload (the live `reminder` event below is not
        // stored anywhere else). A failed insert must not block the live
        // broadcast or Telegram delivery, so it is recorded in
        // deliveryResults (surfaced via the reminder_delivery tool-call log)
        // instead of rethrown.
        if (agentCore) {
          try {
            const chatSessionId = agentCore.resolveInjectionSessionId(String(userId))
            db.prepare(
              'INSERT INTO chat_messages (session_id, user_id, role, content, metadata) VALUES (?, ?, ?, ?, ?)'
            ).run(
              chatSessionId,
              userId,
              'system',
              formatReminderPlainText(scheduledTask.name, scheduledTask.prompt),
              JSON.stringify({
                type: 'reminder',
                cronjobId: scheduledTask.id,
                name: scheduledTask.name,
                message: scheduledTask.prompt,
              }),
            )
            deliveryResults.push('chat_messages: reminder persisted')
          } catch (err) {
            logger.error(`[axiom] Failed to persist reminder "${scheduledTask.name}":`, err)
            deliveryResults.push(`chat_messages: persist failed - ${(err as Error).message}`)
          }
        } else {
          deliveryResults.push('chat_messages: not persisted (agent core unavailable)')
        }

        chatEventBus.broadcast({
          type: 'reminder',
          userId,
          source: 'task',
          reminderMessage: scheduledTask.prompt,
          reminderName: scheduledTask.name,
          cronjobId: scheduledTask.id,
        })
        deliveryResults.push('chatEventBus: broadcast sent')

        if (telegramBot) {
          const chatId = telegramBot.getTelegramChatIdForUser(userId)
          if (chatId) {
            const telegramHtml = formatReminderTelegramHtml(scheduledTask.name, scheduledTask.prompt)
            telegramBot.sendTaskNotification(chatId, telegramHtml).then(ok => {
              const status = ok ? 'sent' : 'failed'
              logToolCall(db, {
                sessionId: reminderSessionId,
                toolName: 'reminder_delivery',
                input: JSON.stringify({
                  cronjobId: scheduledTask.id,
                  name: scheduledTask.name,
                  message: scheduledTask.prompt,
                  schedule: scheduledTask.schedule,
                }),
                output: JSON.stringify({
                  telegramChatId: chatId,
                  telegramStatus: status,
                  deliveryResults: [...deliveryResults, `telegram: ${status} (chat ${chatId})`],
                }),
                durationMs: 0,
                status: ok ? 'success' : 'error',
              })
            }).catch(err => {
              logger.error(`[axiom] Failed to send Telegram reminder for ${scheduledTask.id}:`, err)
              logToolCall(db, {
                sessionId: reminderSessionId,
                toolName: 'reminder_delivery',
                input: JSON.stringify({
                  cronjobId: scheduledTask.id,
                  name: scheduledTask.name,
                  message: scheduledTask.prompt,
                  schedule: scheduledTask.schedule,
                }),
                output: JSON.stringify({
                  error: (err as Error).message,
                  deliveryResults: [...deliveryResults, `telegram: error - ${(err as Error).message}`],
                }),
                durationMs: 0,
                status: 'error',
              })
            })
            logger.log(`[axiom] Reminder "${scheduledTask.name}" sent via Telegram to chat ${chatId}`)
          } else {
            deliveryResults.push('telegram: no linked chat for this user (requires approved telegram_users entry linked to the same user_id)')
            logger.log(`[axiom] No linked Telegram chat for user ${userId}`)

            chatEventBus.broadcast({
              type: 'system',
              userId,
              source: 'task',
              text: 'Telegram reminder could not be delivered: no approved Telegram account is linked to this user. Open Settings → Telegram, let the Telegram account message the bot, then approve and assign it to this user.',
            })

            logToolCall(db, {
              sessionId: reminderSessionId,
              toolName: 'reminder_delivery',
              input: JSON.stringify({
                cronjobId: scheduledTask.id,
                name: scheduledTask.name,
                message: scheduledTask.prompt,
                schedule: scheduledTask.schedule,
              }),
              output: JSON.stringify({ deliveryResults }),
              durationMs: 0,
              status: 'error',
            })
          }
        } else {
          deliveryResults.push('telegram: bot not available')
          logger.log(`[axiom] No Telegram bot available for reminder "${scheduledTask.name}"`)

          chatEventBus.broadcast({
            type: 'system',
            userId,
            source: 'task',
            text: 'Telegram reminder could not be delivered because the Telegram bot is not available.',
          })

          logToolCall(db, {
            sessionId: reminderSessionId,
            toolName: 'reminder_delivery',
            input: JSON.stringify({
              cronjobId: scheduledTask.id,
              name: scheduledTask.name,
              message: scheduledTask.prompt,
              schedule: scheduledTask.schedule,
            }),
            output: JSON.stringify({ deliveryResults }),
            durationMs: 0,
            status: 'error',
          })
        }

        logger.log(`[axiom] Reminder "${scheduledTask.name}" fired for user ${userId}`)
      },
    },
  })

  const taskToolsOptions = {
    taskRuntime: taskRuntime.tasks,
    getDefaultProvider: getTaskDefaultProvider,
    resolveProvider,
    defaultMaxDurationMinutes: taskSettings.maxDurationMinutes,
    maxDurationMinutesCap: taskSettings.maxDurationMinutes * 2,
  }

  const taskScopedToolsDeps: ScopedToolsDeps = {
    db,
    builtinToolsConfig: () => loadRuntimeSettings().builtinToolsConfig,
    quotaService: quotaMonitorService,
    taskTools: taskToolsOptions,
  }

  function getBackgroundTaskToolNames(): string[] {
    const bootstrapAdminId = getBootstrapAdminId(db)
    const scope = bootstrapAdminId !== null ? resolveUserScope(db, bootstrapAdminId) : null
    const fallbackScope: UserScope = {
      id: 0,
      username: 'admin',
      role: 'admin',
      isBootstrapAdmin: true,
      paths: resolveUserPaths('admin', true),
      settings: { chatModel: null, thinkingLevel: 'off', language: 'en', timezone: 'UTC' },
    }
    return [...createScopedTools(scope ?? fallbackScope, taskScopedToolsDeps).map(tool => tool.name), CODEMODE_TOOL_NAME]
  }

  // Wrap the schedule boundary so deleting a cronjob also evicts its
  // cached reminder session id. Without this, a cronjob deleted mid-
  // process leaves a dangling entry in `reminderSessionByCronjobId`
  // (and an abandoned `sessions` row) that lives for the lifetime of
  // the process.
  const cronjobSchedulesForTools = new Proxy(taskRuntime.schedules, {
    get(target, prop, receiver) {
      if (prop === 'delete') {
        return (id: string) => {
          const deleted = target.delete(id)
          if (deleted) evictReminderSession(id)
          return deleted
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })

  const scheduleToolsOptions = {
    taskRuntime: cronjobSchedulesForTools,
  }

  // Exclusive tools of the interactive agent, built once per user runtime so
  // every tool is bound to the runtime's own user and interactive session.
  // The base tool set is assembled inside agent-runtime.ts via createBaseAgentTools().
  const createUserTools = ({ scope, getInteractiveSessionId }: UserToolsContext): AgentTool[] => {
    if (scope) {
      return createScopedTools(scope, {
        ...taskScopedToolsDeps,
        scheduleTools: scheduleToolsOptions,
        getInteractiveSessionId,
        excludeBaseTools: true,
      })
    }
    // Identities without a user row (e.g. unlinked Telegram accounts) get no
    // task or cronjob tools: they cannot own tasks and must not reach other users' tasks.
    return [
      createSendFileTool({
        getCurrentToolUserId: () => undefined,
        getCurrentInteractiveSessionId: getInteractiveSessionId,
      }),
    ]
  }

  taskRuntime.schedules.start()

  const healthMonitorService = new HealthMonitorService({ db, providerManager: null })
  healthMonitorService.start()

  quotaMonitorService.start()

  const consolidationScheduler = new MemoryConsolidationScheduler({
    db,
    taskRuntime: taskRuntime.tasks,
    getDefaultProvider: getTaskDefaultProvider,
    sessionManager: backgroundSessions,
  })
  consolidationScheduler.start()

  const agentHeartbeatService = new AgentHeartbeatService({
    taskRuntime: taskRuntime.tasks,
    db,
    getDefaultProvider: getTaskDefaultProvider,
  })
  agentHeartbeatService.start()

  const uploadCleanupService = new UploadCleanupService(db)
  uploadCleanupService.start()

  // Only the events the turn runner does not already stream to every attached
  // channel; the assistant side of a Telegram turn reaches web clients through
  // their own runner subscription.
  const onTelegramChatEvent = (event: TelegramChatEvent) => {
    if (event.userId == null) return
    chatEventBus.broadcast({
      type: event.type,
      userId: event.userId,
      source: 'telegram',
      sessionId: event.sessionId,
      text: event.text,
      senderName: event.senderName,
      attachment: event.attachment,
      replyContext: event.replyContext,
    })
  }

  function wireAgentCoreEvents(): void {
    if (!agentCore) return

    agentCore.setOnSessionEnd((
      userId: string,
      sessionId: string,
      summary: string | null,
      opts,
    ) => {
      const numericUserId = parseNumericUserId(userId)
      const isBackground = !!opts?.background

      // CRITICAL: `sessionId` is the id of the session that just ENDED,
      // explicitly captured by SessionManager.handleNewCommandAsync at the
      // moment the user clicked "New Session". Do NOT replace it with any
      // "current session" lookup (e.g. `sessionManager.getSession(userId)`)
      // — by the time a background summary lands, the user is already
      // chatting in the new session and that lookup would return the
      // wrong id, causing the divider row + summary to be written into
      // the NEW session's transcript instead of the OLD one.
      const dividerMetadata = JSON.stringify({ type: 'session_divider', summary: summary ?? null })
      // Date the divider at the session's end, not at `now`: a background
      // summary lands seconds after the user already sent messages in the new
      // session, and chat history is ordered by timestamp — a `now` divider
      // would reappear *below* those messages after a page reload.
      db.prepare(
        `INSERT INTO chat_messages (session_id, user_id, role, content, metadata, timestamp)
         VALUES (?, ?, ?, ?, ?, COALESCE((SELECT ended_at FROM sessions WHERE id = ?), datetime('now')))`
      ).run(sessionId, numericUserId, 'system', summary ?? '', dividerMetadata, sessionId)

      if (numericUserId !== null) {
        if (isBackground) {
          // Background path: the originating client already received a
          // `session_end` (without text) the moment it clicked
          // "New Session". Re-broadcasting `session_end` here would
          // render a duplicate divider, so we instead emit a dedicated
          // `session_summary` event. The carried `sessionId` is the
          // *ended* session's id so clients can match it back to the
          // empty divider they already rendered and fill in the
          // summary in place. Clients that hadn't seen the immediate
          // `session_end` (e.g. another browser tab) treat the event
          // as a signal to render a fresh divider for the old
          // session.
          if (summary) {
            chatEventBus.broadcast({
              type: 'session_summary',
              userId: numericUserId,
              source: 'web',
              sessionId,
              text: summary,
            })
          }
        } else {
          // Synchronous path (timeout, provider_change): broadcast
          // `session_end` with the summary so every connected client
          // renders a divider in one shot.
          chatEventBus.broadcast({
            type: 'session_end',
            userId: numericUserId,
            source: 'web',
            text: summary ?? undefined,
          })
        }
      }

      triggerFactExtraction({
        db,
        userId,
        sessionId,
        trigger: 'session_end',
      })
    })

    // Per-injection streaming state, keyed by the unique `injectionId`
    // (NOT the session id). Concurrent injections for the same user
    // share a session id, so keying by session id would cross-contaminate
    // their buffers. `telegramDelivered` is per-injection too so the
    // broadcast on `done` reflects the right delivery state.
    interface InjectionStreamState {
      responseBuffer: string
      telegramDelivered: boolean
    }
    const streamStateByInjection = new Map<string, InjectionStreamState>()

    agentCore.setOnTaskInjectionChunk((chunk) => {
      // Correlate the chunk with its pending metadata via `chunk.injectionId`,
      // which AgentCore guarantees to equal the per-injection UUID we
      // registered in `pendingInjections`. Keying by session id would
      // collide across concurrent injections targeting the same user's
      // cached session — the whole point of the injectionId token.
      const injectionId = chunk.injectionId
      if (!injectionId) {
        logger.warn('[axiom] Task injection chunk has no injectionId; dropping')
        return
      }
      const pendingMeta = pendingInjections.get(injectionId)
      if (!pendingMeta) {
        logger.warn(`[axiom] No pending injection for injectionId ${injectionId}; dropping chunk`)
        return
      }
      const persistSessionId = pendingMeta.sessionId

      let streamState = streamStateByInjection.get(injectionId)
      if (!streamState) {
        streamState = { responseBuffer: '', telegramDelivered: false }
        streamStateByInjection.set(injectionId, streamState)
      }

      try {
        if (chunk.type === 'text' && chunk.text) {
          streamState.responseBuffer += chunk.text
        }

        if (chunk.type === 'done') {
          const responseText = streamState.responseBuffer

          if (telegramBot && responseText && pendingMeta.deliveryChannel === 'telegram') {
            const chatId = telegramBot.getTelegramChatIdForUser(pendingMeta.userId)
            if (chatId) {
              streamState.telegramDelivered = true
              telegramBot.sendFormattedMessage(chatId, responseText).catch(err => {
                logger.error(`[axiom] Failed to send Telegram for task ${pendingMeta.taskId}:`, err)
              })
            }
          }

          if (responseText) {
            try {
              const metadata = JSON.stringify({ type: 'task_injection_response', telegramDelivered: streamState.telegramDelivered })
              // Persist under the injection session — same id the task-result
              // row was written under in `deliverTaskNotification`, so both
              // rows live together and are reachable via
              // `buildConversationHistory`.
              db.prepare(
                'INSERT INTO chat_messages (session_id, user_id, role, content, metadata) VALUES (?, ?, ?, ?, ?)'
              ).run(persistSessionId, pendingMeta.userId, 'assistant', responseText, metadata)
            } catch (err) {
              logger.error('[axiom] Failed to persist task injection response:', err)
            }
          }
        }

        // Injection turns bypass the TurnRunner, so their compaction notices are persisted here.
        const compaction = chunk.type === 'compaction' && chunk.compaction
          ? saveContextCompactionNotice(db, { sessionId: persistSessionId, userId: pendingMeta.userId, info: chunk.compaction })
          : undefined

        try {
          chatEventBus.broadcast({
            type: chunk.type === 'done' ? 'done' : chunk.type,
            userId: pendingMeta.userId,
            source: 'task',
            sessionId: persistSessionId,
            compaction,
            text: chunk.text,
            toolName: chunk.toolName,
            toolCallId: chunk.toolCallId,
            toolArgs: chunk.toolArgs,
            toolResult: chunk.toolResult,
            toolIsError: chunk.toolIsError,
            nestedCalls: chunk.nestedCalls,
            error: chunk.error,
            telegramDelivered: chunk.type === 'done' ? streamState.telegramDelivered : undefined,
            isTaskInjection: true,
          })
        } catch (err) {
          logger.error('[axiom] Failed to broadcast task injection chunk:', err)
        }
      } finally {
        if (chunk.type === 'done') {
          // Clear per-injection state regardless of success/failure so
          // stale buffers can't leak into a subsequent injection.
          streamStateByInjection.delete(injectionId)
          pendingInjections.delete(injectionId)
        }
      }
    })
  }

  async function restartTelegramBot(): Promise<void> {
    if (!agentCore) {
      logger.warn('[axiom] Cannot start Telegram bot: no agent core initialized')
      return
    }

    unregisterTelegramEmailApproval?.()
    unregisterTelegramEmailApproval = null

    if (telegramBot) {
      try {
        await telegramBot.stop()
      } catch {
        // ignore
      }
      telegramBot = null
    }

    telegramBot = createTelegramBot(
      agentCore,
      db,
      onTelegramChatEvent,
      (queueDepth) => runtimeMetrics.setQueueDepth('telegram', queueDepth),
      turnRunner,
    )
    if (telegramBot) {
      try {
        await telegramBot.start()
        unregisterTelegramEmailApproval = registerEmailApprovalNotifier(telegramBot.createEmailApprovalNotifier())
        logger.log('[axiom] Telegram bot (re)started')
      } catch (err) {
        logger.error('[axiom] Failed to start Telegram bot:', err)
        telegramBot = null
      }
    } else {
      logger.log('[axiom] Telegram bot disabled or not configured')
    }
  }

  async function initOrUpdateAgentCore(): Promise<void> {
    const provider = getActiveProvider()
    if (!provider) {
      logger.warn('[axiom] No provider configured — chat will be unavailable. Configure a provider in Settings.')
      return
    }

    const previousAgentCore = agentCore

    try {
      if (previousAgentCore) {
        try {
          await previousAgentCore.endAllSessions()
        } catch (err) {
          logger.error('[axiom] Failed to end sessions before provider change:', err)
        }

        try {
          await previousAgentCore.dispose()
        } catch (err) {
          logger.error('[axiom] Failed to dispose previous agent core:', err)
        }
      }

      const activeModelId = getActiveModelId()
      const model = buildModel(provider, activeModelId ?? undefined)
      const apiKey = await getApiKeyForProvider(provider).catch((err) => {
        logger.error('[axiom] Failed to resolve active provider API key; chat may be unavailable until provider auth is fixed, but Telegram commands will still start:', err)
        return provider.apiKey || 'no-key'
      })
      const fallbackProvider = getFallbackProvider()

      providerManager = new ProviderManager(provider, fallbackProvider)

      agentCore = new AgentCore({
        model,
        apiKey,
        db,
        createUserTools,
        providerConfig: provider,
        providerManager,
        sessionTimeoutMinutes,
        quotaService: quotaMonitorService,
      })

      providerManager.on('mode:fallback', async () => {
        if (!agentCore || !providerManager) return
        const effectiveProvider = providerManager.getEffectiveProvider()
        if (!effectiveProvider) return

        try {
          const fbModelId = getFallbackModelId()
          const key = await getApiKeyForProvider(effectiveProvider)
          agentCore.swapProvider(effectiveProvider, key, fbModelId ?? undefined)
          logger.log(`[axiom] Swapped to fallback provider: ${effectiveProvider.name} (${fbModelId ?? getProviderDefaultModel(effectiveProvider)})`)
        } catch (err) {
          logger.error('[axiom] Failed to swap to fallback provider:', err)
        }
      })

      providerManager.on('mode:normal', async () => {
        if (!agentCore || !providerManager) return
        const effectiveProvider = providerManager.getEffectiveProvider()
        if (!effectiveProvider) return

        try {
          const actModelId = getActiveModelId()
          const key = await getApiKeyForProvider(effectiveProvider)
          agentCore.swapProvider(effectiveProvider, key, actModelId ?? undefined)
          logger.log(`[axiom] Swapped back to primary provider: ${effectiveProvider.name} (${actModelId ?? getProviderDefaultModel(effectiveProvider)})`)
        } catch (err) {
          logger.error('[axiom] Failed to swap to primary provider:', err)
        }
      })

      healthMonitorService.setProviderManager(providerManager)

      wireAgentCoreEvents()

      agentCore.init().catch(err => {
        logger.error('[axiom] Error during agentCore.init():', err)
      })

      await restartTelegramBot()

      logger.log(`[axiom] Agent core initialized with provider: ${provider.name} (${activeModelId ?? getProviderDefaultModel(provider)})`)
      if (fallbackProvider) {
        const fallbackModelId = getFallbackModelId()
        logger.log(`[axiom] Fallback provider configured: ${fallbackProvider.name} (${fallbackModelId ?? getProviderDefaultModel(fallbackProvider)})`)
      }
    } catch (err) {
      logger.error('[axiom] Failed to initialize agent core:', err)
    }
  }

  await initOrUpdateAgentCore()

  return {
    db,
    runtimeMetrics,
    healthMonitorService,
    quotaMonitorService,
    consolidationScheduler,
    agentHeartbeatService,
    uploadCleanupService,
    taskEventBus,
    chatEventBus,
    chatActions,
    turnRunner,
    getAgentCore: () => agentCore,
    getTaskRuntime: () => taskRuntime,
    resolveProvider,
    getTaskDefaultProvider,
    getBackgroundTaskToolNames,
    getTelegramBot: () => telegramBot,
    onTelegramSettingsChanged: () => {
      restartTelegramBot().catch((err) => {
        logger.error('[axiom] Error restarting Telegram bot:', err)
      })
    },
    onActiveProviderChanged: () => {
      initOrUpdateAgentCore().catch((err) => {
        logger.error('[axiom] Error initializing agent core after provider change:', err)
      })
    },
    setWebSocketChatPresenceChecker: (checker) => {
      wsChatPresenceChecker = checker ? checker.hasActiveWebSocket : null
    },
    stopBackgroundServices: async () => {
      healthMonitorService.stop()
      quotaMonitorService.stop()
      consolidationScheduler.stop()
      agentHeartbeatService.stop()
      uploadCleanupService.stop()
      taskRuntime.schedules.stop()
      await mcpConnections.close()

      unregisterTelegramEmailApproval?.()
      unregisterTelegramEmailApproval = null
      unregisterEmailApprovalChat()
      retryChatChannel?.unregister()
      retryChatChannel = null

      if (telegramBot) {
        try {
          await telegramBot.stop()
        } catch {
          // ignore
        }
        telegramBot = null
      }
    },
  }
}
