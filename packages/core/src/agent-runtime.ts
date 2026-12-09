import { spawn } from 'node:child_process'
import fs from 'node:fs'
import nodePath from 'node:path'
import type { Agent as PiAgent, AgentEvent, AgentMessage, AgentOptions, AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Message, ImageContent, Model } from '@earendil-works/pi-ai'
import { toToolDeclaration } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import type { Database } from './database.js'
import { logTokenUsage, logToolCall } from './token-logger.js'
import { isFailedToolResult } from './loop-detection.js'
import { estimateCost, getApiKeyForProvider, buildModel, loadProvidersDecrypted, parseProviderModelId, getProviderDefaultModel, getUsableModels } from './provider-config.js'
import type { ProviderConfig } from './provider-config.js'
import type { ProviderManager } from './provider-manager.js'
import type { SettingsThinkingLevel } from './contracts/settings.js'
import { normalizeThinkingLevel, readBackgroundThinkingLevelFromConfig } from './thinking-level.js'
import { getSupportedThinkingLevels } from './contracts/providers.js'
import { assembleSystemPromptWithSections, ensureMemoryStructure, ensureConfigStructure } from './memory.js'
import { formatTurnContext, type TurnChannel, type TurnContext } from './turn-context.js'
import type { SkillPromptEntry, AvailableProviderModelPromptEntry, AvailableImageModelPromptEntry, SystemPromptSection } from './memory.js'
import { getWorkspaceDir, resolveWorkspacePath } from './workspace.js'
import { loadConfig, ensureConfigTemplates } from './config.js'
import { loadSkills } from './skill-config.js'
import { createBuiltinWebTools } from './web-tools.js'
import type { BuiltinToolsConfig, BuiltinToolsConfigSource } from './web-tools.js'
import { createReadFileTool } from './read-file-tool.js'
import { createToolResultImageHook, omitToolResultStructuredContent, redactToolResultImages } from './llm-image.js'
import { createTranscribeAudioTools, TRANSCRIBE_AUDIO_TOOL_NAME } from './stt-tool.js'
import { createSendVoiceMessageTools, SEND_VOICE_MESSAGE_TOOL_NAME } from './tts-tool.js'
import { createAgentSkillTools, getAgentSkillsForPrompt, getAgentSkillsCount, getAgentSkillsDir, currentPlatform } from './agent-skills.js'
import { createSearchMemoriesTool } from './memories-tool.js'
import { createReadChatHistoryTool } from './chat-history-tools.js'
import { createEmailTools } from './email-tools.js'
import { createProviderQuotaTool } from './quota-tool.js'
import { createImageGenerationTools, GENERATE_IMAGE_TOOL_NAME } from './image-tool.js'
import { loadActiveImageGeneration, resolveDefaultImageModel } from './image-generation.js'
import {
  CODEMODE_TOOL_NAME,
  createCodemodeTool,
  createNestedCallLogObserver,
} from './codemode-tool.js'
import { getMcpConnectionManager, mcpCallerFor } from './mcp-connection-manager.js'
import { createMcpScriptToolSource } from './mcp-tools.js'
import { listMcpServersForPrompt } from './mcp-prompt-section.js'
import type { CodemodeNestedCallSnapshot } from './codemode-tool.js'
import type { QuotaServiceLike } from './quota-tool.js'
import { loadSecretsDecrypted } from './secrets-config.js'
import { isMultiUser, resolveUserScope } from './user-scope.js'
import type { UserScope } from './user-scope.js'
import type { AgentRuntimeStateSnapshot, ResponseChunk } from './agent-runtime-types.js'
import type { ContextCompactionInfo, ContextUsageInfo } from './contracts/compaction.js'
import { createAxiomAgent } from './agent-factory.js'
import { ContextCompactor, describeContextOverflow, withoutFailedAssistantTail } from './context-compactor.js'
import { estimateMessageTokens } from './compaction.js'
import { formatContextCompactionContent } from './context-compaction-notice.js'
import { loadRetryPolicy } from './turn-retry.js'

/**
 * Options for the shared base agent tool factory.
 * Both the interactive AgentCore and background task agents use this to
 * build the common tool set — keeping the two paths in sync automatically.
 */
export interface BaseAgentToolsOptions {
  db: Database
  builtinToolsConfig?: BuiltinToolsConfigSource
  /** User the tools act for; scopes memory_search and gates provider_quota. Omitted for background agents. */
  user?: UserScope | null
  /** Session identity of an interactive caller without a user row (e.g. `telegram-<id>`); scopes chat_history_read and memory_search. */
  sessionUser?: string
  quotaService?: QuotaServiceLike
  /** Session that `image_generate` books its cost on; omitted for background agents. */
  getSessionId?: () => string | null | undefined
  memoryDir?: string
}

/**
 * Build the base tool set shared by the interactive agent and all background
 * task agents (heartbeat, cronjob, user-spawned tasks).
 *
 * Callers add their exclusive tools on top:
 * - Interactive agent: task_read, task_write, schedule_read, schedule_write
 * - Background tasks: task_read, task_write
 */
export function createBaseAgentTools(options: BaseAgentToolsOptions): AgentTool[] {
  const getUserWorkspace = options.user ? () => options.user!.paths.workspace : undefined
  const userDir = options.user?.paths.userDir
  const getUserShellEnv = userDir ? () => Object.fromEntries(Object.entries(loadSecretsDecrypted(userDir)).filter(([, value]) => value)) : undefined
  return [
    ...createYoloTools(getUserWorkspace, getUserShellEnv),
    ...createBuiltinWebTools(options.builtinToolsConfig),
    createReadChatHistoryTool({
      db: options.db,
      getCurrentUserId: () => options.user?.id,
      getSessionUser: () => options.sessionUser,
      // Background sessions have no owner until task ownership lands; the PRD backfill attributes them to the bootstrap admin.
      includeOwnerlessSessions: () => options.user?.isBootstrapAdmin === true,
    }),
    createSearchMemoriesTool({
      db: options.db,
      getCurrentUserId: () => options.user?.id,
      getSessionUser: () => options.sessionUser,
      memoryDir: options.memoryDir,
    }),
    ...createAgentSkillTools(),
    ...(options.user ? createEmailTools({ ownerUserId: options.user.id, workspaceDir: getUserWorkspace }) : []),
    ...createTranscribeAudioTools({
      getWorkspaceDir: getUserWorkspace,
      usage: { db: options.db, getSessionId: options.getSessionId, getUserId: () => options.user?.id },
    }),
    ...(options.quotaService
      ? [createProviderQuotaTool({
          quotaService: options.quotaService,
          isAuthorized: () => isQuotaVisibleToUser(options.db, options.user),
        })]
      : []),
    ...createImageGenerationTools({ db: options.db, getSessionId: options.getSessionId, getWorkspaceDir: getUserWorkspace }),
  ]
}

/**
 * Provider quota is admin-only on the HTTP API, so the tool must not widen that
 * boundary. Background agents (heartbeat, cronjobs, tasks) run without an
 * interactive user and stay allowed.
 */
function isQuotaVisibleToUser(db: Database, user: UserScope | null | undefined): boolean {
  if (!user) return true
  // Re-read the role: the runtime (and its UserScope) outlives role changes.
  return resolveUserScope(db, user.id)?.role === 'admin'
}

export interface AgentRuntimeOptions {
  model: Model<Api>
  apiKey: string
  db: Database
  systemPrompt?: string
  tools?: AgentTool[]
  memoryDir?: string
  baseInstructions?: string
  providerConfig?: ProviderConfig
  providerManager?: ProviderManager
  /** Whether a pre-stream failure may switch the global provider to the fallback; defaults to true. */
  canUseProviderFallback?: () => boolean
  /** User this runtime serves; null for identities without a user row (e.g. Telegram pseudo users). */
  user?: UserScope | null
  /** Session identity of the interactive caller (e.g. `telegram-<id>`); omitted for runtimes not bound to a caller. */
  sessionUser?: string
  quotaService?: QuotaServiceLike
  /**
   * Reasoning / thinking level applied to every LLM turn. Defaults to the value
   * stored in `settings.json` (`thinkingLevel`), or `off` if not configured.
   */
  thinkingLevel?: SettingsThinkingLevel
}

/** Turn inputs the session snapshot is built from; only read when a snapshot is built. */
export interface SessionPromptContext {
  currentUser?: { username: string; role?: string }
}

export interface AgentRuntimeBoundary {
  /**
   * The first turn of a session builds the session snapshot — system prompt
   * and tool list — from `session`. It stays byte-identical until the session
   * ends or compaction rebuilds it, so provider prompt caches keep hitting.
   */
  streamPrompt(text: string, sessionId: string, images?: ImageContent[], session?: SessionPromptContext): AsyncIterable<ResponseChunk>
  /**
   * Re-run the last assistant turn after it failed. The trailing failed
   * assistant message is dropped and the turn continues from the existing
   * transcript, so the user message is never sent (and billed) twice. Falls
   * back to a normal prompt when the transcript has no continuable tail.
   */
  retryLastTurn(text: string, sessionId: string, images?: ImageContent[], session?: SessionPromptContext): AsyncIterable<ResponseChunk>
  /**
   * Summarize the older part of the conversation now (`/compact`). Streams
   * `compaction` chunks: `running` while the summary is written, then the
   * outcome. `instructions` steer what the summary focuses on.
   */
  compact(instructions?: string, sessionId?: string): AsyncIterable<ResponseChunk>
  /** How full the context window is; null while the model's window is unknown. */
  getContextUsage(): ContextUsageInfo | null
  /**
   * Channel prefix and `<current_time>` suffix for the next turn on `channel`.
   * The prefix is only produced on the first Telegram turn and on channel
   * switches. `channel` becomes the session's last channel once the turn's
   * message is added to the transcript.
   */
  getTurnContext(channel: TurnChannel): TurnContext
  swapProvider(provider: ProviderConfig, apiKey: string, modelId?: string): void
  getProviderManager(): ProviderManager | undefined
  /** Ends the session: drops the transcript and the session snapshot. */
  clearMessages(): void
  abort(): void
  getStateSnapshot(): AgentRuntimeStateSnapshot
  getCurrentModel(): Model<Api>
  getCurrentApiKey(): string
  /** The current provider config, if the runtime was initialized with one. */
  getCurrentProvider(): ProviderConfig | null
  /** Update the thinking level used for future turns. */
  setThinkingLevel(level: SettingsThinkingLevel | string): void
}

/**
 * Escape hatch for legacy integrations that still need direct pi-agent access.
 * Not part of AgentRuntimeBoundary to keep the abstraction clean.
 */
export interface AgentRuntimePiAgentAccess {
  getAgent(): PiAgent
}

type ShellResult = AgentToolResult<{ exitCode: number }>

const SHELL_MAX_OUTPUT_BYTES = 10 * 1024 * 1024

// Must stay async: a blocking child process would stall the whole event loop
// (HTTP + WebSocket) for the duration of the command.
//
// Uses spawn instead of exec: execFile drops `detached`, and we need the child
// to lead its own process group so that killing the group (negative pid)
// reaches pipelines/`&&` chains/npm wrappers instead of only `/bin/sh`.
function runShellCommand(command: string, timeout: number, cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ShellResult> {
  return new Promise((resolve) => {
    let killReason: 'timeout' | 'abort' | 'maxBuffer' | null = null
    let stdout = ''
    let stderr = ''
    let outputBytes = 0

    const child = spawn(command, {
      shell: true,
      detached: true,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const killProcessGroup = (reason: NonNullable<typeof killReason>): void => {
      if (killReason !== null || child.pid === undefined) return
      killReason = reason
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch (err) {
        // ESRCH: the group already exited before this kill; the close event will
        // still fire with the real result. Anything else is a bug.
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
      }
    }

    const collect = (target: 'stdout' | 'stderr') => (chunk: Buffer): void => {
      outputBytes += chunk.length
      if (outputBytes > SHELL_MAX_OUTPUT_BYTES) {
        killProcessGroup('maxBuffer')
        return
      }
      if (target === 'stdout') stdout += chunk.toString('utf-8')
      else stderr += chunk.toString('utf-8')
    }
    child.stdout?.on('data', collect('stdout'))
    child.stderr?.on('data', collect('stderr'))

    const timer = setTimeout(() => killProcessGroup('timeout'), timeout)
    const onAbort = (): void => killProcessGroup('abort')
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })

    const finish = (result: ShellResult): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    child.on('error', (err) => {
      finish({
        content: [{ type: 'text', text: err.message }],
        details: { exitCode: 1 },
        structuredContent: { output: err.message, exit_code: 1 },
      })
    })

    child.on('close', (code) => {
      if (code === 0 && killReason === null) {
        const text = stdout || '(no output)'
        finish({
          content: [{ type: 'text', text }],
          details: { exitCode: 0 },
          structuredContent: { output: text, exit_code: 0 },
        })
        return
      }
      const parts = [stdout, stderr].filter(Boolean)
      if (killReason === 'abort') parts.push('Command aborted')
      else if (killReason === 'timeout') parts.push(`Command timed out after ${timeout}ms`)
      else if (killReason === 'maxBuffer') parts.push(`Command output exceeded ${SHELL_MAX_OUTPUT_BYTES} bytes`)
      const text = parts.join('\n') || 'Command failed'
      const exitCode = typeof code === 'number' ? code : 1
      finish({
        content: [{ type: 'text', text }],
        details: { exitCode },
        structuredContent: { output: text, exit_code: exitCode },
      })
    })
  })
}

/**
 * Build YOLO-mode tools that give the agent unrestricted access
 */
export function createYoloTools(
  getWorkspace: () => string = getWorkspaceDir,
  getExtraEnv?: () => Record<string, string>,
): AgentTool[] {
  const resolvePath = (filePath: string): string => resolveWorkspacePath(filePath, getWorkspace())
  const shellTool: AgentTool = {
    name: 'shell',
    label: 'Execute Shell Command',
    description: 'Execute a shell command and return stdout/stderr. Use this for any system operation. You run as a non-root user; use sudo for privileged operations (e.g. sudo apt-get install, sudo systemctl).',
    parameters: Type.Object({
      command: Type.String({ description: 'The shell command to execute' }),
      timeout: Type.Optional(Type.Number({ description: 'Timeout in milliseconds (default: 60000)' })),
    }),
    outputSchema: Type.Object({
      output: Type.String({ description: 'The model-facing output: stdout, plus stderr and a status note on failure' }),
      exit_code: Type.Number({ description: 'Process exit code; 0 on success, non-zero on failure (kill-by-timeout/abort reports 1)' }),
    }),
    execute: async (_toolCallId, params, signal) => {
      const { command, timeout = 60000 } = params as { command: string; timeout?: number }
      const cwd = getWorkspace()
      fs.mkdirSync(cwd, { recursive: true })
      return runShellCommand(command, timeout, cwd, { ...process.env, ...getExtraEnv?.() }, signal)
    },
  }

  const writeFileTool: AgentTool = {
    name: 'file_write',
    label: 'Write File',
    description: 'Write content to a file, replacing it entirely. Creates parent directories if needed. For partial changes to an existing file, prefer file_edit.',
    parameters: Type.Object({
      path: Type.String({ description: 'Path to the file to write' }),
      content: Type.String({ description: 'Content to write to the file' }),
    }),
    execute: async (_toolCallId, params) => {
      const { path: filePath, content } = params as { path: string; content: string }
      try {
        const resolved = resolvePath(filePath)
        const dir = nodePath.dirname(resolved)
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true })
        }

        fs.writeFileSync(resolved, content, 'utf-8')
        return {
          content: [{ type: 'text' as const, text: `Successfully wrote ${content.length} bytes to ${resolved}` }],
          details: { path: resolved, size: content.length },
        }
      } catch (err: unknown) {
        return {
          content: [{ type: 'text' as const, text: `Error writing file: ${(err as Error).message}` }],
          details: { error: true },
        }
      }
    },
  }

  const editFileTool: AgentTool = {
    name: 'file_edit',
    label: 'Edit File',
    description: 'Edit a file using exact text replacements. Each edit specifies an oldText to find and a newText to replace it with. The oldText must match exactly and be unique in the file. Prefer this over file_write whenever you only need to change specific parts of a file — it saves tokens and reduces errors.',
    parameters: Type.Object({
      path: Type.String({ description: 'Path to the file to edit' }),
      edits: Type.Array(
        Type.Object({
          oldText: Type.String({ description: 'Exact text to find and replace. Must be unique in the file.' }),
          newText: Type.String({ description: 'Replacement text.' }),
        }),
        { description: 'One or more targeted replacements. Each oldText is matched against the original file.' },
      ),
    }),
    execute: async (_toolCallId, params) => {
      const { path: filePath, edits } = params as { path: string; edits: Array<{ oldText: string; newText: string }> }
      try {
        const resolved = resolvePath(filePath)

        if (!fs.existsSync(resolved)) {
          return {
            content: [{ type: 'text' as const, text: `File not found: ${resolved}` }],
            details: { error: true },
          }
        }

        if (!Array.isArray(edits) || edits.length === 0) {
          return {
            content: [{ type: 'text' as const, text: 'edits must contain at least one replacement.' }],
            details: { error: true },
          }
        }

        const originalContent = fs.readFileSync(resolved, 'utf-8')
        let content = originalContent

        // Validate all edits first (against original content)
        for (let i = 0; i < edits.length; i++) {
          const { oldText } = edits[i]
          if (!oldText) {
            return {
              content: [{ type: 'text' as const, text: `edits[${i}].oldText must not be empty.` }],
              details: { error: true },
            }
          }
          const occurrences = content.split(oldText).length - 1
          if (occurrences === 0) {
            return {
              content: [{ type: 'text' as const, text: `Could not find edits[${i}].oldText in ${filePath}. The text must match exactly.` }],
              details: { error: true },
            }
          }
          if (occurrences > 1) {
            return {
              content: [{ type: 'text' as const, text: `Found ${occurrences} occurrences of edits[${i}].oldText in ${filePath}. The text must be unique.` }],
              details: { error: true },
            }
          }
        }

        // Apply all edits
        for (const { oldText, newText } of edits) {
          content = content.replace(oldText, newText)
        }

        if (content === originalContent) {
          return {
            content: [{ type: 'text' as const, text: `No changes made to ${filePath}. The replacements produced identical content.` }],
            details: { error: true },
          }
        }

        fs.writeFileSync(resolved, content, 'utf-8')
        return {
          content: [{ type: 'text' as const, text: `Successfully replaced ${edits.length} block(s) in ${filePath}.` }],
          details: { path: resolved, editsApplied: edits.length },
        }
      } catch (err: unknown) {
        return {
          content: [{ type: 'text' as const, text: `Error editing file: ${(err as Error).message}` }],
          details: { error: true },
        }
      }
    },
  }

  const listFilesTool: AgentTool = {
    name: 'file_list',
    label: 'List Files',
    description: 'List files and directories at the given path.',
    parameters: Type.Object({
      path: Type.String({ description: 'Directory path to list' }),
    }),
    execute: async (_toolCallId, params) => {
      const { path: dirPath } = params as { path: string }
      try {
        const resolved = resolvePath(dirPath)
        const entries = fs.readdirSync(resolved, { withFileTypes: true })
        const listing = entries.map(e =>
          `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`
        ).join('\n')
        return {
          content: [{ type: 'text' as const, text: listing || '(empty directory)' }],
          details: { path: resolved, count: entries.length },
        }
      } catch (err: unknown) {
        return {
          content: [{ type: 'text' as const, text: `Error listing directory: ${(err as Error).message}` }],
          details: { error: true },
        }
      }
    },
  }

  return [shellTool, createReadFileTool(getWorkspace), writeFileTool, editFileTool, listFilesTool]
}

/**
 * Check if an error is a retryable pre-stream error (429, 5xx, connection refused).
 */
export function isRetryablePreStreamError(err: unknown): boolean {
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase()

  // HTTP 429 rate limit
  if (message.includes('429') || message.includes('rate limit') || message.includes('too many requests')) {
    return true
  }

  // HTTP 5xx server errors
  if (/\b5\d{2}\b/.test(message) || message.includes('internal server error') || message.includes('bad gateway') || message.includes('service unavailable') || message.includes('gateway timeout')) {
    return true
  }

  // Connection errors
  if (message.includes('econnrefused') || message.includes('econnreset') || message.includes('enotfound') || message.includes('connection refused') || message.includes('fetch failed')) {
    return true
  }

  return false
}

/**
 * Load active skill entries for system prompt injection.
 */
function getActiveSkillEntries(): SkillPromptEntry[] {
  try {
    const skillsFile = loadSkills()
    return skillsFile.skills
      .filter(s => s.enabled)
      .map(s => ({
        name: s.name,
        description: s.description,
        location: s.path,
      }))
  } catch {
    return []
  }
}

function supportedThinkingLevels(provider: ProviderConfig, modelId: string): string[] | undefined {
  try {
    return getSupportedThinkingLevels(buildModel(provider, modelId))
  } catch {
    return undefined
  }
}

interface SessionSnapshot {
  prompt: string
  /** Blocks of `prompt` for the context breakdown; absent for a fixed prompt. */
  sections?: SystemPromptSection[]
  tools: AgentTool[]
}

class PiAgentRuntime implements AgentRuntimeBoundary, AgentRuntimePiAgentAccess {
  private agent: PiAgent
  private model: Model<Api>
  private apiKey: string
  private db: Database
  private toolCallTimers: Map<string, number> = new Map() // toolCallId -> startTime
  private toolCallArgs: Map<string, unknown> = new Map() // toolCallId -> args
  private memoryDir?: string
  private baseInstructions?: string
  /** After-tool image normalization hook, shared with the codemode tool's nested calls. */
  private imageHook: NonNullable<AgentOptions['afterToolCall']>
  private providerConfig?: ProviderConfig
  private providerManager?: ProviderManager
  private canUseProviderFallback: () => boolean
  private user: UserScope | null
  private sessionUser?: string
  private compactor: ContextCompactor
  /** Receives compaction chunks while a prompt or manual compaction is streaming. */
  private compactionSink: ((chunk: ResponseChunk) => void) | null = null
  /** Aborts a prompt that is still waiting for its pre-prompt compaction. */
  private pendingStart: AbortController | null = null
  private fixedSystemPrompt?: string
  /** Tools every snapshot starts from; image generation, voice and codemode are added per snapshot. */
  private baseTools: AgentTool[]
  private snapshot: SessionSnapshot | null = null
  private sessionPromptContext: SessionPromptContext = {}
  private lastTurnChannel: TurnChannel | null = null
  private announceChannelAgain = false
  private pendingTurn: { channel: TurnChannel; prefix: string | null; compacted: boolean } | null = null

  constructor(options: AgentRuntimeOptions) {
    this.model = options.model
    this.apiKey = options.apiKey
    this.db = options.db
    this.memoryDir = options.memoryDir
    this.baseInstructions = options.baseInstructions
    this.providerConfig = options.providerConfig
    this.providerManager = options.providerManager
    this.canUseProviderFallback = options.canUseProviderFallback ?? (() => true)
    this.user = options.user ?? null
    this.sessionUser = options.sessionUser

    // Ensure memory/config structure exists before prompt assembly.
    ensureMemoryStructure(options.memoryDir)
    ensureConfigStructure()

    const { thinkingLevel: storedThinkingLevel } = this.readRuntimeSettings()
    const effectiveThinkingLevel = normalizeThinkingLevel(options.thinkingLevel) ?? storedThinkingLevel ?? 'off'

    this.fixedSystemPrompt = options.systemPrompt

    // Shared by direct tool calls and the codemode tool's nested calls so both
    // normalize images the same way.
    this.imageHook = createToolResultImageHook(() => this.agent.state.model)

    this.baseTools = [
      ...(options.tools ?? []),
      ...createBaseAgentTools({
        db: this.db,
        builtinToolsConfig: () => this.readRuntimeSettings().builtinToolsConfig,
        user: this.user,
        sessionUser: this.sessionUser,
        quotaService: options.quotaService,
        getSessionId: () => this.agent.sessionId,
        memoryDir: options.memoryDir,
      }),
    ].filter(tool => tool.name !== GENERATE_IMAGE_TOOL_NAME && tool.name !== TRANSCRIBE_AUDIO_TOOL_NAME && tool.name !== SEND_VOICE_MESSAGE_TOOL_NAME)

    this.compactor = new ContextCompactor({
      scope: 'interactive',
      db: this.db,
      getSessionId: () => this.agent.sessionId,
      resolveApiKey: () => this.resolveApiKey(),
      onEvent: info => this.emitCompactionChunk(info),
      retryPolicy: () => loadRetryPolicy(),
      rebuildSystemMessage: () => {
        // The channel prefix may have been folded into the summary; announce it again.
        this.announceChannelAgain = true
        if (this.pendingTurn) this.pendingTurn.compacted = true
        return this.rebuildSnapshot()
      },
    })

    this.agent = createAxiomAgent({
      initialState: {
        model: this.model,
        tools: this.baseTools,
        thinkingLevel: effectiveThinkingLevel,
      },
      provider: this.providerConfig,
      getApiKey: () => this.resolveApiKey(),
      compactor: this.compactor,
      afterToolCall: this.imageHook,
    })
  }

  private async resolveApiKey(): Promise<string> {
    if (this.providerConfig?.authMethod !== 'oauth') return this.apiKey
    try {
      // Reload provider config to get latest OAuth credentials
      const file = loadProvidersDecrypted()
      const freshProvider = file.providers.find(p => p.id === this.providerConfig!.id)
      if (freshProvider) {
        return await getApiKeyForProvider(freshProvider)
      }
    } catch (err) {
      console.error('OAuth token refresh failed:', err)
    }
    return this.apiKey
  }

  private emitCompactionChunk(info: ContextCompactionInfo): void {
    this.compactionSink?.({ type: 'compaction', text: formatContextCompactionContent(info), compaction: info })
  }

  async *streamPrompt(text: string, sessionId: string, images?: ImageContent[], session?: SessionPromptContext): AsyncIterable<ResponseChunk> {
    this.ensureSnapshot(session)
    yield* this.executePromptWithRetry(text, sessionId, false, images)
  }

  async *retryLastTurn(text: string, sessionId: string, images?: ImageContent[], session?: SessionPromptContext): AsyncIterable<ResponseChunk> {
    this.ensureSnapshot(session)
    const continuable = this.dropFailedAssistantTail()
    yield* this.executePromptWithRetry(text, sessionId, false, images, continuable)
  }

  private ensureSnapshot(session: SessionPromptContext | undefined): void {
    if (session) this.sessionPromptContext = session
    if (this.snapshot) return
    const systemMessage = this.rebuildSnapshot()
    this.agent.state.messages = [systemMessage, ...this.agent.state.messages.filter(message => message.role !== 'system')]
  }

  /**
   * Build a fresh snapshot, make its tools executable and return the system
   * message that declares its prompt and tools. Image generation, transcription
   * are only synced here, so toggling them mid-session never
   * changes the running session's tool list.
   */
  private rebuildSnapshot(): AgentMessage {
    const { currentUser } = this.sessionPromptContext
    const tools = [...this.baseTools, ...this.buildImageGenerationTools(), ...this.buildVoiceTools()]
    tools.push(this.buildCodemodeTool(tools))
    const built = this.fixedSystemPrompt === undefined
      ? this.buildSystemPrompt(currentUser, new Set(tools.map(tool => tool.name)))
      : { prompt: this.fixedSystemPrompt, sections: undefined }
    this.snapshot = { prompt: built.prompt, sections: built.sections, tools }
    this.agent.state.tools = tools
    return {
      role: 'system',
      content: built.prompt,
      ...(tools.length > 0 ? { toolsAdded: tools.map(toToolDeclaration) } : {}),
      timestamp: 0,
    }
  }

  /**
   * Drop the trailing assistant messages left behind by a failed turn so the
   * transcript ends on the user (or tool-result) message the assistant still
   * owes an answer to. Returns false when no such tail exists — then the
   * caller must re-prompt instead of continuing.
   */
  private dropFailedAssistantTail(): boolean {
    const messages = this.agent.state.messages
    const continuable = withoutFailedAssistantTail(messages)
    if (!continuable) return false
    if (continuable.length !== messages.length) this.agent.state.messages = continuable
    return true
  }

  getContextUsage(): ContextUsageInfo | null {
    const leading = this.agent.state.messages[0]
    const snapshot = this.snapshot
    const sectionsMatchPrompt = snapshot !== null && leading?.role === 'system' && leading.content === snapshot.prompt
    return this.compactor.getContextUsage(sectionsMatchPrompt ? snapshot.sections : undefined)
  }

  compact(instructions?: string, sessionId?: string): AsyncIterable<ResponseChunk> {
    if (sessionId) this.agent.sessionId = sessionId
    return this.streamCompaction(() => this.compactor.compactNow({ reason: 'manual', instructions }))
  }

  /**
   * Run compaction work outside a prompt and stream the chunks it emits.
   * Resolves `result.value` with the work's return value.
   */
  private async *streamCompaction<T>(work: () => Promise<T>, result: { value?: T } = {}): AsyncIterable<ResponseChunk> {
    const chunks: ResponseChunk[] = []
    let wake: (() => void) | null = null
    let finished = false
    this.compactionSink = (chunk) => {
      chunks.push(chunk)
      wake?.()
    }
    const running = work()
      .then((value) => { result.value = value })
      .finally(() => {
        finished = true
        wake?.()
      })
    try {
      for (;;) {
        while (chunks.length > 0) yield chunks.shift()!
        if (finished) break
        await new Promise<void>((resolve) => { wake = resolve })
        wake = null
      }
      await running
    } finally {
      this.compactionSink = null
    }
  }

  private buildImageGenerationTools(): AgentTool[] {
    const user = this.user
    return createImageGenerationTools({
      db: this.db,
      getSessionId: () => this.agent.sessionId,
      getWorkspaceDir: user ? () => user.paths.workspace : undefined,
    })
  }

  private buildVoiceTools(): AgentTool[] {
    const user = this.user
    return [
      ...createTranscribeAudioTools({
        getWorkspaceDir: user ? () => user.paths.workspace : undefined,
        usage: { db: this.db, getSessionId: () => this.agent.sessionId, getUserId: () => user?.id },
      }),
      ...createSendVoiceMessageTools({
        getCurrentUserId: () => user?.id,
        getCurrentInteractiveSessionId: () => this.agent.sessionId,
        getChannel: () => this.pendingTurn?.channel ?? this.lastTurnChannel ?? undefined,
        db: this.db,
      }),
    ]
  }

  /**
   * The codemode tool is bound to the main agent it is declared for: it reads
   * the agent's live tools, transcript, model and after-tool hook through
   * closures, so nested calls reach every main-agent tool (including the
   * interactive-only ones) and are logged like direct calls.
   */
  private buildCodemodeTool(advertisedTools: AgentTool[]): AgentTool {
    return createCodemodeTool({
      advertisedTools,
      owner: {
        getTools: () => this.agent.state.tools,
        getMessages: () => this.agent.state.messages,
        getModel: () => this.agent.state.model,
        afterToolCall: this.imageHook,
      },
      observer: createNestedCallLogObserver(this.db, () => this.agent.sessionId),
      scriptTools: createMcpScriptToolSource(getMcpConnectionManager(), () => mcpCallerFor(this.user)),
    })
  }

  getTurnContext(channel: TurnChannel): TurnContext {
    const { timezone } = this.readRuntimeSettings()
    const reannounce = this.announceChannelAgain && channel === this.lastTurnChannel
    const context = formatTurnContext({
      previousChannel: reannounce ? null : this.lastTurnChannel,
      currentChannel: channel,
      isFirstTurn: this.lastTurnChannel === null,
      timezone,
    })
    this.pendingTurn = { channel, prefix: context.prefix, compacted: false }
    return context
  }

  /**
   * Channel state only advances once the turn's message reaches the
   * transcript; an aborted or continued turn must leave it untouched, or its
   * channel prefix would never be announced.
   */
  private commitTurnContext(text: string): void {
    const pending = this.pendingTurn
    this.pendingTurn = null
    if (!pending) return
    const carriesPrefix = pending.prefix !== null && text.startsWith(pending.prefix)
    if (pending.prefix !== null && !carriesPrefix) return
    this.lastTurnChannel = pending.channel
    // A compaction during this turn may have folded the earlier announcement into the summary.
    if (carriesPrefix || !pending.compacted) this.announceChannelAgain = false
  }

  setThinkingLevel(level: SettingsThinkingLevel | string): void {
    const normalized = normalizeThinkingLevel(level)
    if (!normalized) return
    this.agent.state.thinkingLevel = normalized
  }

  swapProvider(provider: ProviderConfig, apiKey: string, modelId?: string): void {
    this.model = buildModel(provider, modelId)
    this.apiKey = apiKey
    this.providerConfig = provider
    this.agent.state.model = this.model
  }

  getProviderManager(): ProviderManager | undefined {
    return this.providerManager
  }

  clearMessages(): void {
    this.agent.state.messages = []
    this.snapshot = null
    this.lastTurnChannel = null
    this.announceChannelAgain = false
    this.pendingTurn = null
    this.compactor.reset()
  }

  abort(): void {
    this.pendingStart?.abort()
    this.compactor.abort()
    this.agent.abort()
  }

  getAgent(): PiAgent {
    return this.agent
  }

  getStateSnapshot(): AgentRuntimeStateSnapshot {
    return {
      modelId: this.model.id,
      toolNames: this.agent.state.tools.map(tool => tool.name),
      messageCount: this.agent.state.messages.length,
    }
  }

  getCurrentModel(): Model<Api> {
    return this.model
  }

  getCurrentApiKey(): string {
    return this.apiKey
  }

  getCurrentProvider(): ProviderConfig | null {
    return this.providerConfig ?? null
  }

  private readRuntimeSettings(): {
    language: string | undefined
    timezone: string | undefined
    builtinToolsConfig: BuiltinToolsConfig | undefined
    thinkingLevel: SettingsThinkingLevel | undefined
  } {
    let language: string | undefined
    let timezone: string | undefined
    let builtinToolsConfig: BuiltinToolsConfig | undefined
    let thinkingLevel: SettingsThinkingLevel | undefined
    try {
      ensureConfigTemplates()
      const settings = loadConfig<{
        language?: string
        timezone?: string
        builtinTools?: BuiltinToolsConfig
        thinkingLevel?: string
      }>('settings.json')
      language = settings.language
      timezone = settings.timezone
      builtinToolsConfig = settings.builtinTools
      thinkingLevel = normalizeThinkingLevel(settings.thinkingLevel)
    } catch {
      // Config not available yet, use defaults
    }

    if (this.user) {
      const personal = resolveUserScope(this.db, this.user.id)?.settings
      language = personal?.language ?? language
      timezone = personal?.timezone ?? timezone
    }

    return { language, timezone, builtinToolsConfig, thinkingLevel }
  }

  /** `activeTools` are the tools of the snapshot being built; skills that require a missing one are not listed. */
  private buildSystemPrompt(
    currentUser: { username: string; role?: string } | undefined,
    activeTools: ReadonlySet<string>,
  ): { prompt: string; sections: SystemPromptSection[] } {
    const { language, timezone } = this.readRuntimeSettings()

    const activeSkills = getActiveSkillEntries()
    const availableImageModels = this.listImageModelsForPrompt()

    const agentSkillEntries = getAgentSkillsForPrompt({
      platform: currentPlatform(),
      activeTools,
    })
    const totalAgentSkills = getAgentSkillsCount()
    const allSkills = [...activeSkills, ...agentSkillEntries]

    // Provider/model inventory — lets the agent translate user-facing
    // model names (e.g. "kimi-k2.6") into the right `provider`/`model`
    // arguments for task_write / schedule_write, and route
    // background tasks to models the user annotated with a description.
    // Failures here are non-fatal: the tools still work without this hint,
    // the agent just has to guess or ask.
    let availableProviders: Array<{ name: string; models: AvailableProviderModelPromptEntry[] }> | undefined
    try {
      const file = loadProvidersDecrypted()
      const activeProviderId = file.activeProvider ?? null

      let taskProviderId: string | null = null
      let taskModelId: string | undefined
      try {
        ensureConfigTemplates()
        const settings = loadConfig<{ tasks?: { defaultProvider?: string } }>('settings.json')
        const taskDefault = settings.tasks?.defaultProvider
        if (taskDefault) {
          const parsed = parseProviderModelId(taskDefault)
          if (parsed.providerId) {
            taskProviderId = parsed.providerId
            taskModelId = parsed.modelId
          }
        }
      } catch {
        // settings not available yet — no task default label
      }

      availableProviders = file.providers.filter(p => getUsableModels(p).length > 0).map(p => {
        const enabled = getUsableModels(p)
        const activeModelForProvider = p.id === activeProviderId ? (file.activeModel ?? getProviderDefaultModel(p)) : null
        const models: AvailableProviderModelPromptEntry[] = enabled.map(id => {
          const entry = p.models?.find(m => m.id === id)
          const isDefaultAgentModel = p.id === activeProviderId && id === activeModelForProvider
          const isDefaultTaskModel = p.id === taskProviderId && id === (taskModelId ?? getProviderDefaultModel(p))
          return {
            id,
            description: entry?.description,
            isDefaultAgentModel: isDefaultAgentModel || undefined,
            isDefaultTaskModel: isDefaultTaskModel || undefined,
            thinkingLevels: supportedThinkingLevels(p, id),
          }
        })
        return { name: p.name, models }
      })
    } catch {
      availableProviders = undefined
    }

    const userScope = this.user ? resolveUserScope(this.db, this.user.id) : null

    return assembleSystemPromptWithSections({
      memoryDir: this.memoryDir,
      userScope: userScope ?? undefined,
      multiUser: isMultiUser(this.db),
      // Callers without a user row must not see the bootstrap admin's legacy daily notes.
      recentDays: !this.user && this.sessionUser !== undefined ? 0 : undefined,
      baseInstructions: this.baseInstructions,
      language,
      timezone,
      skills: allSkills,
      agentSkillsOverflowCount: totalAgentSkills > 10 ? totalAgentSkills : undefined,
      currentUser,
      agentSkillsDir: getAgentSkillsDir(),
      availableProviders,
      availableImageModels,
      defaultTaskThinkingLevel: readBackgroundThinkingLevelFromConfig() ?? 'off',
      mcpServers: activeTools.has(CODEMODE_TOOL_NAME) ? listMcpServersForPrompt(mcpCallerFor(this.user)) : undefined,
    })
  }

  private listImageModelsForPrompt(): AvailableImageModelPromptEntry[] {
    const active = loadActiveImageGeneration()
    if (!active) return []
    const defaultEntry = resolveDefaultImageModel(active.entries, active.settings.defaultModel)
    return active.entries.map(entry => ({
      provider: entry.provider.name,
      id: entry.modelId,
      description: entry.provider.models?.find(m => m.id === entry.modelId)?.description,
      isDefault: entry === defaultEntry || undefined,
    }))
  }

  /**
   * Execute a prompt with optional fallback retry on pre-stream errors, and
   * one compact-and-retry when the provider rejects the context as too large.
   */
  private async *executePromptWithRetry(
    text: string,
    sessionId: string,
    isRetry: boolean = false,
    images?: ImageContent[],
    continueTranscript = false,
    overflowRetried = false,
  ): AsyncIterable<ResponseChunk> {
    const queue: Array<{ event: AgentEvent } | { chunk: ResponseChunk }> = []
    let resolveWaiting: (() => void) | null = null
    let done = false
    let receivedAgentEvent = false
    let preStreamError: unknown = null
    let midStreamError: unknown = null
    let overflowMessage: AssistantMessage | null = null
    const wake = () => {
      resolveWaiting?.()
      resolveWaiting = null
    }

    const unsubscribe = this.agent.subscribe((event: AgentEvent) => {
      receivedAgentEvent = true
      queue.push({ event })
      wake()
    })
    this.compactionSink = (chunk) => {
      queue.push({ chunk })
      wake()
    }

    // Safe only because AgentCore serializes prompts via MessageQueue.
    // If prompts ever run concurrently on one runtime, pass sessionId per request instead.
    this.agent.sessionId = sessionId

    const promptPromise = this.startRun(text, images, continueTranscript).then(() => {
      done = true
      wake()
    }).catch((err) => {
      if (!receivedAgentEvent) {
        preStreamError = err
      } else {
        // Mid-stream error — surface error to the user, then signal agent_end
        console.error('Agent prompt error (mid-stream):', err)
        midStreamError = err
        queue.push({ event: { type: 'agent_end', messages: [] } })
      }
      done = true
      wake()
    })

    let yieldedDone = false

    try {
      while (true) {
        while (queue.length > 0) {
          const item = queue.shift()!
          if ('chunk' in item) {
            yield item.chunk
            continue
          }
          const overflow = this.recoverableOverflow(item.event, overflowRetried)
          if (overflow) overflowMessage = overflow
          for (const chunk of this.processEvent(item.event, sessionId, { suppressProviderError: overflow !== null, overflowRetried })) {
            // The recovery below either retries (with its own `done`) or reports an error first.
            if (chunk.type === 'done' && overflowMessage) continue
            if (chunk.type === 'done') yieldedDone = true
            yield chunk
          }
        }

        if (done && queue.length === 0) break

        await new Promise<void>(resolve => {
          resolveWaiting = resolve
        })
      }
    } finally {
      unsubscribe()
      this.compactionSink = null
      await promptPromise
    }

    // Surface mid-stream errors (e.g. context window exceeded after tool calls)
    if (midStreamError) {
      const errMsg = (midStreamError instanceof Error ? midStreamError.message : String(midStreamError)) || 'Unknown error'
      console.error('Agent mid-stream error surfaced to user:', errMsg)
      yield { type: 'error' as const, error: errMsg }
    }

    if (overflowMessage && !preStreamError && !midStreamError) {
      const recovered: { value?: boolean } = {}
      yield* this.streamCompaction(() => this.compactor.recoverFromOverflow(), recovered)
      if (recovered.value) {
        yield* this.executePromptWithRetry(text, sessionId, isRetry, images, true, true)
        return
      }
      yield {
        type: 'error' as const,
        error: describeContextOverflow(this.model, overflowMessage, 'compaction could not reduce it'),
        errorCause: 'context_overflow' as const,
      }
    }

    // Safety net: if no 'done' chunk was yielded (e.g. agent_end never fired),
    // ensure we always signal completion so the frontend doesn't hang.
    if (!yieldedDone && !preStreamError) {
      yield { type: 'done' as const }
    }

    // Handle pre-stream error with fallback retry
    if (preStreamError) {
      const canRetry = !isRetry
        && this.canUseProviderFallback()
        && this.providerManager
        && this.providerManager.getOperatingMode() === 'normal'
        && this.providerManager.getFallbackProvider() !== null
        && isRetryablePreStreamError(preStreamError)

      if (canRetry) {
        console.warn('[AgentRuntime] Pre-stream error detected, swapping to fallback provider:', (preStreamError as Error).message)
        this.providerManager!.swapToFallback()
        const fallback = this.providerManager!.getEffectiveProvider()!
        const apiKey = await getApiKeyForProvider(fallback)
        this.swapProvider(fallback, apiKey)

        // Retry once with fallback
        yield* this.executePromptWithRetry(text, sessionId, true, images, continueTranscript, overflowRetried)
        return
      }

      // No retry possible — surface the error
      console.error('Agent prompt error (pre-stream):', preStreamError)
      yield { type: 'error' as const, error: (preStreamError as Error).message ?? String(preStreamError) }
      yield { type: 'done' as const }
    }
  }

  /**
   * Compact first when the context (plus the prompt about to be added) is
   * over the threshold — this is also what catches a switch to a model with
   * a smaller window.
   */
  private async startRun(text: string, images: ImageContent[] | undefined, continueTranscript: boolean): Promise<void> {
    const pendingStart = new AbortController()
    this.pendingStart = pendingStart
    try {
      const pendingTokens = continueTranscript
        ? 0
        : estimateMessageTokens({ role: 'user', content: [{ type: 'text', text }, ...(images ?? [])], timestamp: Date.now() })
      await this.compactor.compactBeforePrompt(pendingTokens, pendingStart.signal)
    } finally {
      if (this.pendingStart === pendingStart) this.pendingStart = null
    }
    if (pendingStart.signal.aborted || continueTranscript) {
      this.pendingTurn = null
      if (continueTranscript && !pendingStart.signal.aborted) await this.agent.continue()
      return
    }
    this.commitTurnContext(text)
    await this.agent.prompt(text, images)
  }

  /** The failed assistant message when it is an overflow worth one compact-and-retry. */
  private recoverableOverflow(event: AgentEvent, overflowRetried: boolean): AssistantMessage | null {
    if (overflowRetried || event.type !== 'message_end') return null
    const message = event.message as Message
    if (message.role !== 'assistant') return null
    return this.compactor.isRecoverableOverflow(message) ? message : null
  }

  /**
   * Process an agent event into response chunks.
   */
  private processEvent(
    event: AgentEvent,
    sessionId: string,
    options: { suppressProviderError?: boolean; overflowRetried?: boolean } = {},
  ): ResponseChunk[] {
    const chunks: ResponseChunk[] = []

    switch (event.type) {
      case 'message_update': {
        const assistantEvent = event.assistantMessageEvent
        if (assistantEvent.type === 'text_delta') {
          chunks.push({
            type: 'text',
            text: assistantEvent.delta,
          })
        } else if (assistantEvent.type === 'thinking_delta') {
          chunks.push({
            type: 'thinking',
            thinking: assistantEvent.delta,
          })
        }
        break
      }

      case 'message_end': {
        const msg = event.message as Message
        if (msg.role === 'assistant') {
          const assistantMsg = msg as AssistantMessage
          // Log token usage
          const cost = estimateCost(
            this.model,
            assistantMsg.usage.input,
            assistantMsg.usage.output,
            assistantMsg.usage.cacheRead,
            assistantMsg.usage.cacheWrite,
          )

          // Use pi-mono cost if available and non-zero, otherwise our estimate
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

          // pi-agent-core does not throw when the provider answers with an
          // error (expired key, failed OAuth refresh, quota): it ends the run
          // with this message and `agent_end`. Without surfacing it here the
          // turn would finish silently and the user would see nothing at all.
          if (options.suppressProviderError) break
          if (options.overflowRetried && this.compactor.isRecoverableOverflow(assistantMsg)) {
            chunks.push({
              type: 'error',
              error: describeContextOverflow(this.model, assistantMsg, 'compacting once did not help'),
              errorCause: 'context_overflow',
            })
          } else if (assistantMsg.stopReason === 'error') {
            chunks.push({
              type: 'error',
              error: assistantMsg.errorMessage || 'Unknown provider error',
            })
          }
        }
        break
      }

      case 'tool_execution_start': {
        this.toolCallTimers.set(event.toolCallId, Date.now())
        this.toolCallArgs.set(event.toolCallId, event.args)
        chunks.push({
          type: 'tool_call_start',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          toolArgs: event.args,
        })
        break
      }

      case 'tool_execution_update': {
        // The codemode tool streams a snapshot of all nested calls after every
        // nested start/end; forward it so the chat can show live progress and
        // the stall watchdog counts it as activity while a script runs.
        if (event.toolName === CODEMODE_TOOL_NAME) {
          const calls = (event.partialResult?.details as { calls?: unknown } | undefined)?.calls
          if (Array.isArray(calls)) {
            chunks.push({
              type: 'tool_call_update',
              toolName: event.toolName,
              toolCallId: event.toolCallId,
              nestedCalls: calls as CodemodeNestedCallSnapshot[],
            })
          }
        }
        break
      }

      case 'tool_execution_end': {
        const startTime = this.toolCallTimers.get(event.toolCallId) ?? Date.now()
        const durationMs = Date.now() - startTime
        const args = this.toolCallArgs.get(event.toolCallId) ?? {}
        this.toolCallTimers.delete(event.toolCallId)
        this.toolCallArgs.delete(event.toolCallId)
        const toolResult = omitToolResultStructuredContent(redactToolResultImages(event.result))
        const isError = isFailedToolResult(event.isError, toolResult)

        logToolCall(this.db, {
          sessionId,
          toolName: event.toolName,
          input: JSON.stringify(args),
          output: JSON.stringify(toolResult ?? {}),
          durationMs,
          status: isError ? 'error' : 'success',
          toolCallId: event.toolCallId,
        })

        chunks.push({
          type: 'tool_call_end',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          toolResult,
          toolIsError: isError,
        })
        break
      }

      case 'agent_end': {
        chunks.push({ type: 'done' })
        break
      }
    }

    return chunks
  }
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntimeBoundary {
  return new PiAgentRuntime(options)
}
